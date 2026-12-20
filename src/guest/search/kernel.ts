import type { FxGlobal } from "forkscript/effect"

import type { SpawnOptions } from "../CheckAPI.ts"
import { defineActorEffect, defineMicrotaskEffect } from "./effects.ts"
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
  AsyncLocation,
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

/**
 * Runs one model under `hooks`: builds the `CheckAPI`, runs the model's top level and its actors to completion, and
 * reports each fork and outcome. Call it inside `Fx.use(Fx.handler(Search, ...)).run(...)` with a `prune`
 * clause that calls `k.abort()`, so every allocation here is per branch.
 */
export function runModel(Search: SearchEffect, loadModel: () => unknown, hooks: SessionHooks): void {
  const Actor = defineActorEffect()
  const Microtask = defineMicrotaskEffect()
  const fibers: Array<GuestFiber> = []
  /** Every spawned actor's frame, in spawn order (its index is its `actorId`), finished ones included. */
  const frames: Array<ActorFrame> = []
  let currentActor = "main"
  let currentFrame: ActorFrame | null = null
  let inFiber = false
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
    if (hooks.visit) hooks.visit(JSON.stringify(["manual", encodeValue(key, new Set(), true)]), session)
  }

  const stateKey = (key: unknown) => {
    if (typeof key === "function") stateReader = key as () => unknown
    else dedup(key)
  }

  // At a scheduler boundary the suspended frames are the program counters. Use spawn
  // order, independent of which actor happened to yield last. The projection supplies
  // the rest of the state, including any relevant locals the model hasn't exposed.
  const visitState = (kind: string, site: number, label = "") => {
    if (stateReader === null || !hooks.visit) return
    const actors =
      frames.length === 0
        ? null
        : frames.map((frame) =>
            frame.status === "done" ? [frame.actor, "done"] : [frame.actor, frame.status, frame.site, frame.locals],
          )
    const data = encodeValue(stateReader(), new Set(), true)
    hooks.visit(JSON.stringify([kind, site, label, actors, data]), session)
  }

  const noteActor = (actor: string) => {
    if (!actor) return
    if (!session.actors.includes(actor)) session.actors.push(actor)
    if (hooks.actor) hooks.actor(actor)
  }

  const fork = (request: ForkRequest): number => {
    const chosen = hooks.fork(request, session)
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
    if (line > 0 && inFiber && currentFrame !== null) currentFrame.line = line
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
    const snapshot = session.snapshot()
    record(snapshot === undefined ? { kind: "assert", message } : { kind: "assert", message, snapshot }, line)
    hooks.fail(message, session)
    return abort()
  }

  /**
   * Runs the spawned actors, across every interleaving, until none can run. At quiescence a blocked daemon stays
   * parked, while a blocked ordinary actor fails the branch as a deadlock on `line` (the `join()`, or 0 after the
   * model).
   */
  const drainFibers = (line: number, site = line): void => {
    while (fibers.length > 0) {
      const runnable: Array<number> = []
      for (let i = 0; i < fibers.length; i++) {
        const fiber = fibers[i]
        if (fiber !== undefined && (!fiber.condition || fiber.condition())) runnable.push(i)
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
      const previousInFiber = inFiber
      currentActor = fiber.actor
      currentFrame = fiber.frame
      inFiber = true
      fiber.frame.status = "running"
      fiber.resume()
      currentActor = previousActor
      currentFrame = previousFrame
      inFiber = previousInFiber
    }
  }

  const spawnAt = (line: number, actor: string, body: () => void, options?: SpawnOptions, site = line) => {
    if (typeof body !== "function") throw new Error(`spawn("${actor}") expects a function body`)
    if (options !== undefined && (typeof options !== "object" || options === null)) {
      throw new Error(`spawn("${actor}", body, options) expects an options object`)
    }
    enter(line)
    const daemon = options?.daemon === true
    noteActor(actor)
    const frame: ActorFrame = {
      actorId: frames.length,
      actor,
      line: line > 0 ? line : inFiber && currentFrame !== null ? currentFrame.line : 0,
      site: -site - 1,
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
    if (inFiber) throw new Error("join() must be called from the top-level model, not inside spawn()")
    drainFibers(line, site)
  }

  const yieldAt = (line: number, event?: string, detail?: unknown, site = line) => {
    if (!inFiber || currentFrame === null) throw new Error("yield() can only be called inside a spawned actor")
    enter(line)
    const encoded = detail === undefined ? undefined : safeEncodeJson(detail)
    if (encoded !== undefined && isPlainObject(detail)) currentFrame.locals = encoded
    currentFrame.site = site
    currentFrame.status = "yielded"
    if (event !== undefined) logStep(currentActor, event, encoded, line, true)
    Actor.yield(null)
  }

  const waitUntilAt = (line: number, condition: () => boolean, site = line) => {
    if (!inFiber || currentFrame === null) throw new Error("waitUntil() can only be called inside a spawned actor")
    enter(line)
    while (!condition()) {
      currentFrame.site = site
      currentFrame.status = "waiting"
      Actor.yield(condition)
    }
  }

  const localsAt = (line: number, vars: Record<string, unknown>) => {
    if (!inFiber || currentFrame === null) throw new Error("locals() can only be called inside a spawned actor")
    if (!isPlainObject(vars)) throw new Error("locals(...) expects a plain object of variables")
    enter(line)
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
    if (!Array.isArray(options) || options.length === 0) {
      throw new Error(`choose("${label}") requires at least one option`)
    }
    enter(line)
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

  const exploreAsyncAt = <T>(
    line: number,
    fn: () => Promise<T>,
    checkFn: (value: T, schedule: Array<number>) => string | null,
    options?: { maxBranches?: number },
    site = line,
  ) => {
    const maxBranches = options?.maxBranches ?? hooks.maxBranches
    if (!Number.isSafeInteger(maxBranches) || maxBranches < 1) throw new Error("Invalid maxBranches")
    enter(line)

    if (stateReader !== null) visitState("async", site)
    let value: T
    let schedule: Array<number>
    let jobLocations: Array<AsyncLocation | null> | undefined
    const replayed = hooks.replayAsync ? hooks.replayAsync(session) : null
    if (replayed !== null) {
      // Replay drives one recorded schedule directly. Its original ordinal can be
      // larger than the single-branch budget used to run the replay.
      fork({
        kind: "async",
        prompt: "Async microtask schedule",
        optionCount: options?.maxBranches ?? Number.MAX_SAFE_INTEGER,
        describe: () => [],
      })
      let cursor = 0
      const replaySchedule = Fx.handler(Microtask, {
        Schedule(readyCount, k) {
          if (hooks.captured) hooks.captured()
          const next = replayed[cursor++]
          if (next === undefined || next >= readyCount) throw new Error("Invalid replay microtask index")
          if (hooks.resumed) hooks.resumed()
          if (readyCount > 1 && hooks.worldForked) hooks.worldForked()
          return k.resume(next)
        },
      })
      value = Fx.use(replaySchedule).run(() => Fx.runDelimited(fn))
      if (cursor !== replayed.length) throw new Error("Unused replay microtask indices")
      schedule = replayed
    } else {
      const report = Fx.explorePromisesReport(fn, { maxBranches })
      const outcomes = report.outcomes
      if (outcomes.length === 0) throw new Error("Promise explorer returned no outcomes")
      if (report.truncated && hooks.asyncTruncated)
        hooks.asyncTruncated(maxBranches, options?.maxBranches !== undefined)
      if (hooks.asyncCounted) {
        const counts = scheduleTreeCounts(outcomes.map((outcome) => outcome.schedule))
        hooks.asyncCounted(counts[0], counts[1], counts[2])
      }
      const index = fork({
        kind: "async",
        prompt: "Async microtask schedule",
        optionCount: outcomes.length,
        describe: () =>
          outcomes.map((outcome, i) => ({
            index: i,
            label: `[${outcome.schedule.join(",")}]`,
            actor: null,
            isTrue: false,
            isFalse: false,
          })),
      })
      const outcome = outcomes[index]
      if (outcome === undefined) throw new Error("Missing async outcome")
      value = outcome.value
      schedule = outcome.schedule.slice()
      // Newer ForkScript reports carry one span per scheduled job. Preserve empty
      // entries so that indices still align with the replay schedule.
      type Job = AsyncLocation | { location?: AsyncLocation | null } | null
      const locations = (report as { jobLocations?: Job[] | Job[][] }).jobLocations
      const jobs =
        (outcome as { jobLocations?: Job[] }).jobLocations ??
        (Array.isArray(locations?.[0]) ? (locations as Job[][])[index] : (locations as Job[] | undefined))
      if (jobs !== undefined) {
        jobLocations = jobs.map((job) => (job === null ? null : "line" in job ? job : (job.location ?? null)))
      }
    }

    session.decisions.push(schedule.length, ...schedule)
    if (hooks.depthChanged) hooks.depthChanged(session)
    if (hooks.forked) hooks.forked("async", `schedule [${schedule.join(",")}]`, `[${schedule.join(",")}]`, session)
    record(
      {
        kind: "async",
        schedule: schedule.slice(),
        value: safeEncodeJson(value),
        ...(jobLocations === undefined ? {} : { jobLocations }),
      },
      line,
    )

    const failure = checkFn(value, schedule.slice())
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
    exploreAsync<T>(
      fn: () => Promise<T>,
      checkFn: (value: T, schedule: Array<number>) => string | null,
      options?: { maxBranches?: number },
    ) {
      exploreAsyncAt(this.line, fn, checkFn, options, this.site)
    }
    assert(condition: boolean, message: string) {
      assertAt(this.line, condition, message)
    }
    assume(condition: boolean) {
      assumeAt(this.line, condition)
    }
    stateKey(key: unknown) {
      stateKey(key)
    }
    dedup(key: unknown) {
      dedup(key)
    }
    visited(key: unknown) {
      dedup(key)
    }
    prune(): never {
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
    visited: dedup,
    prune: () => {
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
  drainFibers(0)
  if (stateReader !== null) visitState("complete", 0)
  hooks.pass(session)
}
