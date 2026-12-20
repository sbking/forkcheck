import type { FxGlobal } from "forkscript/effect"

import type { ExploreAsyncOptions, SpawnOptions } from "../CheckAPI.ts"
import { defineActorEffect } from "./effects.ts"
import {
  encodeValue,
  isPlainObject,
  isThenable,
  prettyOptionValue,
  safeEncodeJson,
  scheduleTreeCounts,
} from "./encoding.ts"
import type {
  ActorFrame,
  ForkKind,
  ForkRequest,
  GuestAPI,
  GuestFiber,
  SearchEffect,
  Session,
  SessionHooks,
  Step,
  TraceEvent,
} from "./types.ts"

declare const Fx: FxGlobal

export interface SearchGuard {
  readonly check: () => void
  readonly fatal: (message: string) => never
  readonly pathIndex: (path: number[], depth: number, fork?: { kind: ForkKind; optionCount: number }) => number
}

/**
 * Keep the first engine failure outside both the model's catch blocks and the
 * rewindable search worlds. Only the driver throws the original with its
 * call stack. Give guest code a separate error that it can safely mutate.
 * The boundary also covers continuations resumed later from a driver's queue.
 */
export function withSearchGuard<T>(run: (guard: SearchGuard) => T): T {
  const failure = Fx.shared<Error | null>(null)
  const check = () => {
    if (failure.value !== null) throw new Error(failure.value.message)
  }
  const fatal = (message: string): never => {
    if (failure.value === null) failure.value = new Error(message)
    throw new Error(failure.value.message)
  }
  const pathIndex: SearchGuard["pathIndex"] = (path, depth, fork) => {
    check()
    if (depth >= path.length) return 0
    const next = path[depth]
    if (!fork) return fatal(`Surplus branch index ${next} after terminal depth ${depth}.`)
    if (next === undefined || !Number.isSafeInteger(next) || next < 0 || next >= fork.optionCount) {
      return fatal(`Unavailable ${fork.kind} index ${next} at depth ${depth}. Found ${fork.optionCount} options.`)
    }
    return next
  }
  let result: T
  try {
    result = run({ check, fatal, pathIndex })
  } catch (error) {
    throw failure.value ?? error
  }
  if (failure.value !== null) throw failure.value
  return result
}

/**
 * Runs one model under `hooks`: builds the `CheckAPI`, runs the model's top level and its actors to completion, and
 * reports each fork and outcome. Call it inside `Fx.use(Fx.handler(Search, ...)).run(...)` with a `prune`
 * clause that calls `k.abort()`, so every allocation here is per branch.
 */
export function runModel(Search: SearchEffect, loadModel: () => unknown, guard: SearchGuard, hooks: SessionHooks): void {
  const Actor = defineActorEffect()
  const fibers: Array<GuestFiber> = []
  /** Every spawned actor's frame, in spawn order (its index is its `actorId`), finished ones included. */
  const frames: Array<ActorFrame> = []
  let currentActor = "main"
  let currentFrame: ActorFrame | null = null
  // While an actor runs, main is suspended at this join (including the implicit -1).
  // Zero means its return position is unknown, so actor-local reductions are unsafe.
  let activeJoin: number | null = null
  let insideAsync = false
  const requireOuter = () => {
    guard.check()
    if (insideAsync) throw new Error("Only check.io is available inside exploreAsync. Make choices outside and return failures from the verdict.")
  }
  let stateReader: (() => unknown) | null = null
  let watcher: (() => unknown) | null = null

  const session: Session = {
    trace: [],
    decisions: [],
    branchPath: [],
    actors: [],
    stepBuffer: [],
    snapshot: () => (hooks.observe && watcher !== null ? { canonical: safeEncodeJson(watcher()) } : undefined),
  }

  const abort = (): never => Search.prune()

  const dedup = (key: unknown) => {
    requireOuter()
    if (hooks.visit) hooks.visit(JSON.stringify(["manual", encodeValue(key, new Set(), true)]), session)
  }

  const stateKey = (read: () => unknown) => {
    requireOuter()
    if (typeof read !== "function") throw new Error("check.stateKey expects a function. Use check.dedup(key) for a checkpoint.")
    if (stateReader !== null) throw new Error("check.stateKey can only be registered once per branch.")
    stateReader = read
  }

  // At a scheduler boundary the suspended frames are the program counters. Use spawn
  // order, independent of which actor happened to yield last. The projection supplies
  // the rest of the state, including any relevant locals the model hasn't exposed.
  const visitState = (kind: string, site: number, label = "") => {
    if (site === 0 || activeJoin === 0 || stateReader === null || !hooks.visit) return
    if (frames.some(frame => frame.status !== "done" && frame.site === 0)) return
    const actors =
      frames.length === 0
        ? null
        : frames.map((frame) =>
            frame.status === "done" ? [frame.actor, "done", frame.daemon] : [frame.actor, frame.status, frame.site, frame.locals, frame.daemon],
          )
    const data = encodeValue(stateReader(), new Set(), true)
    hooks.visit(JSON.stringify([kind, site, activeJoin, label, actors, Fx.randomState(), data]), session)
  }

  const noteActor = (actor: string) => {
    if (!actor) return
    if (!session.actors.includes(actor)) session.actors.push(actor)
    if (hooks.actor) hooks.actor(actor)
  }

  const fork = (request: ForkRequest): number => {
    guard.check()
    // This local is captured in the continuation. Resume every sibling at its own
    // branch point, including when another branch ran first on a different layer.
    const cursor = Fx.randomState()
    const chosen = hooks.fork(request, session)
    Fx.restoreRandomState(cursor)
    session.decisions.push(chosen)
    session.branchPath.push(chosen)
    if (hooks.depthChanged) hooks.depthChanged(session)
    return chosen
  }

  /**
   * An instrumented API call at `line` (0 when uninstrumented, as for bracket access) is starting: the running actor's
   * frame moves to an instrumented call's line, and stays where it was for an uninstrumented one.
   */
  const enter = (line: number) => {
    requireOuter()
    if (line > 0 && currentFrame !== null) currentFrame.line = line
  }

  /** Stamps an event with where it happened: `line` when known, and every actor's frame when any were spawned. */
  const locate = (event: TraceEvent, line: number): TraceEvent => {
    if (line > 0) event.line = line
    if (frames.length > 0) {
      event.frames = frames.map((frame) =>
        frame.locals === null
          ? { actorId: frame.actorId, actor: frame.actor, line: frame.line, status: frame.status }
          : {
              actorId: frame.actorId,
              actor: frame.actor,
              line: frame.line,
              status: frame.status,
              locals: frame.locals,
            },
      )
    }
    return event
  }

  const record = (event: TraceEvent, line: number) => {
    if (hooks.observe) session.trace.push(locate(event, line))
  }

  const logStep = (actor: string, event: string, detail: string | undefined, line: number, fromYield: boolean) => {
    noteActor(actor)
    if (!hooks.observe) return
    const entry: Step = { kind: "step", actor, event }
    const snapshot = session.snapshot()
    if (snapshot !== undefined) entry.snapshot = snapshot
    if (detail !== undefined) entry.detail = detail
    if (fromYield) entry.fromYield = true
    session.stepBuffer.push(session.trace.push(locate(entry, line)) - 1)
  }

  const fail = (message: string, line: number): never => {
    try {
      const snapshot = session.snapshot()
      record(snapshot === undefined ? { kind: "assert", message } : { kind: "assert", message, snapshot }, line)
      hooks.fail(message, session)
    } catch (error) {
      // A failed snapshot or terminal validation must not let the model resume a failed assertion.
      return guard.fatal(error instanceof Error ? error.message : "Unable to record assertion failure")
    }
    return abort()
  }

  /**
   * Runs the spawned actors, across every interleaving, until none can run. At quiescence a blocked daemon stays
   * parked, while a blocked ordinary actor fails the branch as a deadlock on `line` (the `join()`, or 0 after the
   * model).
   */
  const drainFibers = (line: number, site: number): void => {
    // A parked predicate is model code too. It runs before any actor is selected.
    const previousJoin = activeJoin
    activeJoin = site
    try {
      dispatch(line, site)
    } finally {
      activeJoin = previousJoin
    }
  }

  const dispatch = (line: number, site: number): void => {
    while (fibers.length > 0) {
      const runnable: Array<number> = []
      for (let i = 0; i < fibers.length; i++) {
        const fiber = fibers[i]
        if (fiber === undefined) continue
        if (fiber.condition) {
          const ready = fiber.condition()
          guard.check()
          if (!ready) continue
        }
        runnable.push(i)
      }
      if (runnable.length === 0) {
        const blocked: Array<string> = []
        for (const fiber of fibers) {
          if (!fiber.daemon && !blocked.includes(fiber.actor)) blocked.push(fiber.actor)
        }
        if (blocked.length > 0) {
          fail(`Deadlock: join() can't finish; blocked in waitUntil(...) forever: ${blocked.join(", ")}`, line)
        }
        return
      }

      if (stateReader !== null) {
        const readyIds = runnable.map((i) => fibers[i]?.frame.actorId ?? -1).sort()
        visitState("schedule", site, readyIds.join(","))
      }
      let pick = 0
      if (runnable.length > 1) {
        const readyActors = runnable.map((index) => fibers[index]?.actor ?? "")
        pick = fork({
          kind: "schedule",
          prompt: "Schedule next actor",
          optionCount: runnable.length,
          describe: () =>
            readyActors.map((actor, index) => ({ index, label: actor, actor, isTrue: false, isFalse: false })),
        })
        const pickedIndex = runnable[pick]
        const pickedFiber = pickedIndex === undefined ? undefined : fibers[pickedIndex]
        if (pickedFiber !== undefined) {
          const picked = pickedFiber.frame
          record(
            { kind: "schedule", actor: picked.actor, actorId: picked.actorId, index: pick, readyActors },
            picked.line,
          )
          if (hooks.forked) hooks.forked("schedule", `run ${picked.actor}`, picked.actor, session)
        }
      }

      const chosenIndex = runnable[pick]
      if (chosenIndex === undefined) return
      const [fiber] = fibers.splice(chosenIndex, 1)
      if (fiber === undefined) return
      const previousActor = currentActor
      const previousFrame = currentFrame
      currentActor = fiber.actor
      currentFrame = fiber.frame
      fiber.frame.status = "running"
      try {
        fiber.resume()
        guard.check()
      } finally {
        currentActor = previousActor
        currentFrame = previousFrame
      }
    }
  }

  const spawnAt = (line: number, actor: string, body: () => void, options?: SpawnOptions, site = line) => {
    enter(line)
    if (typeof body !== "function") throw new Error(`spawn("${actor}") expects a function body`)
    if (options !== undefined && (typeof options !== "object" || options === null)) {
      throw new Error(`spawn("${actor}", body, options) expects an options object`)
    }
    const daemon = options?.daemon === true
    noteActor(actor)
    const frame: ActorFrame = {
      actorId: frames.length,
      actor,
      line: line > 0 ? line : currentFrame !== null ? currentFrame.line : 0,
      site: site === 0 ? 0 : -site - 1,
      daemon,
      status: "yielded",
      locals: null,
    }
    frames.push(frame)
    fibers.push({
      actor,
      frame,
      daemon,
      condition: null,
      resume: () => {
        Fx.use(
          Fx.handler(Actor, {
            return(): void {},
            yield(condition, k): void {
              if (hooks.captured) hooks.captured()
              fibers.push({
                actor,
                frame,
                daemon,
                condition,
                resume: () => {
                  if (hooks.resumed) hooks.resumed()
                  k.resume(undefined)
                },
              })
            },
          }),
        ).run(() => {
          if (isThenable(body())) {
            throw new Error(`spawn("${actor}") body must be synchronous; use yield() instead of await`)
          }
          frame.status = "done"
          frame.locals = null
        })
      },
    })
  }

  const joinAt = (line: number, site = line) => {
    requireOuter()
    if (currentFrame !== null) throw new Error("join() must be called from the top-level model, not inside spawn()")
    drainFibers(line, site)
  }

  const yieldAt = (line: number, event?: string, detail?: unknown, site = line) => {
    enter(line)
    if (currentFrame === null) throw new Error("yield() can only be called inside a spawned actor")
    const encoded = detail === undefined ? undefined : safeEncodeJson(detail)
    if (encoded !== undefined && isPlainObject(detail)) currentFrame.locals = encoded
    currentFrame.site = site
    currentFrame.status = "yielded"
    if (event !== undefined) logStep(currentActor, event, encoded, line, true)
    Actor.yield(null)
  }

  const waitUntilAt = (line: number, condition: () => boolean, site = line) => {
    enter(line)
    if (currentFrame === null) throw new Error("waitUntil() can only be called inside a spawned actor")
    while (!condition()) {
      currentFrame.site = site
      currentFrame.status = "waiting"
      Actor.yield(condition)
    }
  }

  const localsAt = (line: number, vars: Record<string, unknown>) => {
    enter(line)
    if (currentFrame === null) throw new Error("locals() can only be called inside a spawned actor")
    if (!isPlainObject(vars)) throw new Error("locals(...) expects a plain object of variables")
    currentFrame.locals = safeEncodeJson(vars)
  }

  const stepAt = (line: number, eventOrActor: string, maybeEvent?: string, detail?: unknown, site = line) => {
    enter(line)
    const actor = maybeEvent === undefined ? currentActor : eventOrActor
    const event = maybeEvent === undefined ? eventOrActor : maybeEvent
    if (stateReader !== null) visitState("step", site, event)
    logStep(actor, event, detail === undefined ? undefined : safeEncodeJson(detail), line, false)
  }

  const chooseAt = <T>(line: number, label: string, options: ReadonlyArray<T>, site = line): T => {
    enter(line)
    if (!Array.isArray(options) || options.length === 0) {
      throw new Error(`choose("${label}") requires at least one option`)
    }
    if (stateReader !== null) visitState("choice", site, label)
    if (options.length === 1) return options[0] as T
    const index = fork({
      kind: "choice",
      prompt: label,
      optionCount: options.length,
      describe: () =>
        options.map((value, i) => ({
          index: i,
          label: prettyOptionValue(value),
          actor: null,
          isTrue: value === true,
          isFalse: value === false,
        })),
    })
    const chosen = options[index] as T
    record({ kind: "choice", label, index, value: safeEncodeJson(chosen), optionsCount: options.length }, line)
    if (hooks.forked) {
      const pretty = prettyOptionValue(chosen)
      hooks.forked("choice", `${pretty} · ${label}`, pretty, session)
    }
    return chosen
  }

  const io = <T>(label: string, resolve: () => T): Promise<Awaited<T>> => {
    guard.check()
    if (!insideAsync) throw new Error("check.io can only be called inside exploreAsync.")
    if (typeof label !== "string" || !label || typeof resolve !== "function") {
      throw new Error("check.io expects a nonempty label and a callback.")
    }
    return new Promise<Awaited<T>>((fulfill, reject) => {
      Fx.enqueueTask(label, () => {
        try {
          fulfill(resolve() as Awaited<T>)
        } catch (error) {
          reject(error)
        }
      })
    })
  }

  const exploreAsyncAt = <T>(
    line: number,
    fn: () => Promise<T>,
    checkFn: (value: T, schedule: Array<number>) => string | null,
    options?: ExploreAsyncOptions,
    site = line,
  ) => {
    enter(line)
    if (typeof fn !== "function") return guard.fatal("exploreAsync expects a function as its first argument.")
    const maxBranches = options?.maxBranches ?? hooks.maxBranches
    if (!Number.isSafeInteger(maxBranches) || maxBranches < 1) return guard.fatal("Invalid maxBranches")

    if (stateReader !== null) visitState("async", site)
    const replay = hooks.replayAsync?.(session)
    const order = options?.microtaskOrder ?? hooks.microtaskOrder ??
      (replay?.schedule.length && !replay.fifoTasks ? "adversarial" : "fifo")
    const fifoTasks = order === "fifo" && (replay?.schedule.length ?? 0) > 0
    if (replay && (replay.index >= (options?.maxBranches ?? Number.MAX_SAFE_INTEGER) ||
        fifoTasks !== replay.fifoTasks)) return guard.fatal("Invalid async replay schedule")
    // The ordinal labels the branch. The picks alone drive the scheduler. In DFS
    // the first leaf takes only zeroes and each skipped sibling has at least one leaf.
    if (replay && ((replay.index === 0) !== replay.schedule.every(pick => pick === 0) ||
      replay.index < replay.schedule.reduce((sum, pick) => sum + pick, 0))) {
      return guard.fatal("Invalid replay microtask schedule")
    }
    const collect = () => {
      // A synchronous throw from the model is also a guest rejection. Only
      // scheduler failures should escape the report itself.
      const invoke = () => {
        try { return fn() }
        catch (reason) { return Promise.reject(reason) }
      }
      const report = Fx.explorePromisesReport(invoke, {
        maxBranches, order, trace: hooks.observe,
        ...(replay ? { replay: replay.schedule } : {}),
      })
      const outcomes = report.outcomes
      if (outcomes.length === 0) throw new Error("Promise explorer returned no outcomes")
      if (!replay && report.truncated && hooks.asyncTruncated)
        hooks.asyncTruncated(maxBranches, options?.maxBranches !== undefined)
      hooks.asyncCoverage?.(order, report.fifoContended === true && !report.truncated &&
        outcomes.length === 1 && outcomes[0]?.schedule.length === 0)
      if (!replay && hooks.asyncCounted) {
        const counts = scheduleTreeCounts(outcomes.map((outcome) => outcome.schedule))
        hooks.asyncCounted(counts[0], counts[1], counts[2])
      }
      // Keep immutable job data and primitive results out of the continuation copy.
      // Objects stay branch-local so a verdict can mutate them without leaking state.
      const values = outcomes.map((outcome) => outcome.value)
      const immutable = values.every((value) =>
        value === null || (typeof value !== "object" && typeof value !== "function")
      )
      const jobs = Fx.shared(outcomes.map(({ schedule, steps, randomState, rejected }) => ({
        schedule, steps, randomState, rejected,
      })))
      return { jobs, values: immutable ? Fx.shared(values) : { value: values } }
    }
    const runRegion = () => {
      insideAsync = true
      try {
        return collect()
      } catch (error) {
        return guard.fatal(error instanceof Error ? error.message : "Promise exploration failed")
      } finally {
        insideAsync = false
      }
    }
    const { jobs, values } = runRegion()
    const index = fork({
      kind: "async",
      prompt: "Async schedule",
      optionCount: jobs.value.length,
      describe: () =>
        jobs.value.map((outcome, i) => ({
          index: i,
          label: `[${outcome.schedule.join(",")}]`,
          actor: null,
          isTrue: false,
          isFalse: false,
        })),
    })
    const leaf = replay ? 0 : index
    const outcome = jobs.value[leaf]
    if (outcome === undefined) return guard.fatal("Missing async outcome")
    Fx.restoreRandomState(outcome.randomState)
    const value = values.value[leaf] as T
    const schedule = outcome.schedule.slice()
    // Legacy nonempty schedules are adversarial. A DFS leaf's ordinal is
    // at least its first pick, so ordinal + 1 is an unambiguous FIFO marker.
    if (order === "fifo" && schedule.length) session.decisions.push(schedule.length + 1, index + 1, ...schedule)
    else session.decisions.push(schedule.length, ...schedule)
    if (hooks.depthChanged) hooks.depthChanged(session)
    if (hooks.forked) hooks.forked("async", `schedule [${schedule.join(",")}]`, `[${schedule.join(",")}]`, session)
    if (hooks.observe) record(
      {
        kind: "async",
        microtaskOrder: order,
        ...(outcome.rejected ? { rejected: true as const } : {}),
        ...(outcome.steps?.some(step => step.task !== undefined) ? {
          taskLabels: outcome.steps.map(step => step.task ?? null)
        } : {}),
        schedule: schedule.slice(),
        value: safeEncodeJson(value),
        jobIndices: outcome.steps?.map((step) => step.jobIndex) ?? [],
        jobLocations: outcome.steps?.map(({ line, column }) =>
          line === undefined || column === undefined ? null : { line, column }
        ) ?? [],
      },
      line,
    )

    if (outcome.rejected) throw value
    const failure = checkFn(value, schedule.slice())
    if (failure !== null && typeof failure !== "string") throw new Error("exploreAsync verdict must return a string or null.")
    if (failure !== null) fail(failure, line)
  }

  const assertAt = (line: number, condition: boolean, message: string) => {
    enter(line)
    if (!condition) fail(message, line)
  }

  const assumeAt = (line: number, condition: boolean) => {
    enter(line)
    if (condition) return
    hooks.prune(session)
    abort()
  }

  const watch = (readState: () => unknown) => {
    requireOuter()
    if (typeof readState !== "function") {
      throw new Error("watch(...) expects a function returning the state to snapshot")
    }
    watcher = readState
  }

  /**
   * The API bound to one call site's line, as `__at(LINE)` returns it. It holds nothing but the line, so nested calls
   * on other lines can't move it; its methods are shared on the class.
   */
  class LineAPI implements GuestAPI {
    declare readonly line: number
    declare readonly site: number
    constructor(line: number, site = line) {
      guard.check()
      this.line = line
      this.site = site
    }
    __at(line: number, site?: number): GuestAPI {
      return new LineAPI(line, site)
    }
    spawn(actor: string, body: () => void, options?: SpawnOptions) {
      spawnAt(this.line, actor, body, options, this.site)
    }
    join() {
      joinAt(this.line, this.site)
    }
    yield(event?: string, detail?: unknown) {
      yieldAt(this.line, event, detail, this.site)
    }
    waitUntil(condition: () => boolean) {
      waitUntilAt(this.line, condition, this.site)
    }
    locals(vars: Record<string, unknown>) {
      localsAt(this.line, vars)
    }
    step(eventOrActor: string, maybeEvent?: string, detail?: unknown) {
      stepAt(this.line, eventOrActor, maybeEvent, detail, this.site)
    }
    choose<T>(label: string, options: ReadonlyArray<T>): T {
      return chooseAt(this.line, label, options, this.site)
    }
    maybe(label: string): boolean {
      return chooseAt(this.line, label, [false, true], this.site)
    }
    io<T>(label: string, resolve: () => T) {
      return io(label, resolve)
    }
    exploreAsync<T>(
      fn: () => Promise<T>,
      checkFn: (value: T, schedule: Array<number>) => string | null,
      options?: ExploreAsyncOptions,
    ) {
      exploreAsyncAt(this.line, fn, checkFn, options, this.site)
    }
    assert(condition: boolean, message: string) {
      assertAt(this.line, condition, message)
    }
    assume(condition: boolean) {
      assumeAt(this.line, condition)
    }
    stateKey(read: () => unknown) {
      stateKey(read)
    }
    dedup(key: unknown) {
      dedup(key)
    }
    prune(): never {
      requireOuter()
      hooks.prune(session)
      return abort()
    }
    watch(readState: () => unknown) {
      watch(readState)
    }
  }

  const api: GuestAPI = {
    __at: (line, site) => new LineAPI(line, site),
    spawn: (actor, body, options) => spawnAt(0, actor, body, options),
    join: () => joinAt(0),
    yield: (event, detail) => yieldAt(0, event, detail),
    waitUntil: (condition) => waitUntilAt(0, condition),
    locals: (vars) => localsAt(0, vars),
    step: (eventOrActor: string, maybeEvent?: string, detail?: unknown) => stepAt(0, eventOrActor, maybeEvent, detail),
    choose: (label, options) => chooseAt(0, label, options),
    maybe: (label) => chooseAt(0, label, [false, true]),
    exploreAsync: (fn, checkFn, options) => exploreAsyncAt(0, fn, checkFn, options),
    assert: (condition, message) => assertAt(0, condition, message),
    assume: (condition) => assumeAt(0, condition),
    stateKey,
    dedup,
    io,
    prune: () => {
      requireOuter()
      hooks.prune(session)
      return abort()
    },
    watch,
  }

  const modelFn = loadModel()
  if (typeof modelFn !== "function") {
    throw new Error("Model module must export a function (default or named `model`)")
  }
  if (isThenable(modelFn(api))) {
    throw new Error("Top-level model must be synchronous; use spawn() + yield() or exploreAsync()")
  }
  guard.check()
  // Implicit join and completion are unique synthetic program counters.
  drainFibers(0, -1)
  if (stateReader !== null) visitState("complete", -2)
  guard.check()
  hooks.pass(session)
}
