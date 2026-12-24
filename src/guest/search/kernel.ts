import type { FxGlobal } from "forkscript/effect"

import type { ExploreAsyncOptions, SpawnOptions } from "../CheckAPI.ts"
import { defineActorEffect } from "./effects.ts"
import {
  encodeKey,
  isPlainObject,
  isThenable,
  modelErrorMessage,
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

// Both message access and string coercion can execute untrusted guest code.
function safeFormatError(error: unknown, fallback: string): string {
  try {
    const message = error instanceof Error ? error.message : String(error)
    return typeof message === "string" && message ? message : fallback
  } catch {
    return fallback
  }
}

export interface SearchGuard {
  readonly perform: <Args extends unknown[], T>(operation: (...args: Args) => T, ...args: Args) => T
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
  // Pass the payload directly. Capturing a fork request in a wrapper closure
  // retains its option formatter and can copy an entire async report per leaf.
  // Guard only the effect operation. After a successful resume the caller's
  // model code (including any ordinary throw) runs outside this catch.
  const perform: SearchGuard["perform"] = (operation, ...args) => {
    try {
      return operation(...args)
    } catch (error) {
      return fatal(safeFormatError(error, "Unable to capture search continuation"))
    }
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
    result = run({ check, fatal, perform, pathIndex })
  } catch (error) {
    throw failure.value ?? error
  }
  if (failure.value !== null) throw failure.value
  return result
}

/**
 * Unwinds a branch whose outcome is already recorded. Model cleanup can still throw, which must not end the search.
 * An engine failure still does.
 */
export function discardBranch(k: { abort(): unknown }, guard: SearchGuard): void {
  try {
    k.abort()
  } catch {
    // The branch is over, so nothing is left to report this to.
  }
  guard.check()
}

// A cutoff can precede the requested prefix, or fall at the depth limit
// where no options are listed. Keep the bounds even for those hidden forks.
export function sliceBounds() {
  const bounds = Fx.shared<Array<{ name: string; limit: number; raiseWith: string }>>([])
  const asyncTruncated = (limit: number, overridden: boolean) => {
    const raiseWith = overridden ? "exploreAsync(fn, verdict, { maxBranches })" : "--max-branches"
    if (!bounds.value.some(b => b.limit === limit && b.raiseWith === raiseWith)) {
      bounds.value.push({ name: "maxAsyncBranches", limit, raiseWith })
    }
  }
  return { bounds, asyncTruncated }
}

interface SiteGuards {
  reentrant(): void
  index(site: number, value: unknown): unknown
  read(site: number, receiver: unknown, key: string, method: boolean): unknown
}

// Messages ForkScript has only for its own limits. JavaScript runs all of this code, so the model isn't at fault.
const vmLimits = [
  /^(Class static blocks|Private class members \(#name\)|Classes extending null|Resizable ArrayBuffers \(maxByteLength\)|Accessor properties|Object\(\w+\) wrapper objects) are not supported\b/,
  /^(new\.target|Destructuring into super\.x|super\(\) inside an arrow function|The Function constructor|Making an array's length read-only|Syntax '\w+'|The ".*" encoding|Extending the built-in \w+|new .+\(\.\.\.\)) is not supported[.;]/,
  /^'super' is only supported in class methods\.$/,
  / is not a constructor: only classes can be constructed with new\./,
  /^Symbol is not callable; only /,
  /^Array elements share their attributes; only /,
  /^Only data fields may be deleted\.$/,
  /^\w+ without a comparator needs numbers or strings; pass a comparator /,
  / cannot use this callable as an? \w+; wrap it in an arrow function, /,
  /^A built-in cannot call the getter or setter '.*' here; /,
  /^Too many pending promises \(limit /,
  / is not supported in the Rust implementation, only /,
  / result contains a circular value\.$/,
  // ForkScript refuses to convert functions and Promises, where JavaScript makes a string or NaN of them.
  /^(String\.\w+ expects argument \d+ to be a data value|(Unary|Binary) operators require data values|'(\+\+|--)' requires a data value|Object\.groupBy callback must return a data value, .*)\.$/,
  // Using a Promise as a value says "This value is an un-awaited Promise" and stays a counterexample. It's a mistake.
  /^([\w.() ]+ received an|Array\.from expects .*, received an) un-awaited Promise\b/,
  /^ForkCheck can't tell how TypeScript compiles the enum member /,
  /^(Array\.from expects an iterable or array-like value|Object\.assign expects a data object or array target), received a (number|string|boolean|bigint|symbol)\.$/,
  /^Invalid value used .*: a symbol cannot be held weakly\.$/,
  // A static method ForkScript lacks, or a misspelled one. The model's own objects have other names. The period is
  // missing if the TypeScript VM asked a JavaScript engine that lacks the method too.
  /^(Array|ArrayBuffer|BigInt|Boolean|DataView|Date|Error|Function|Iterator|JSON|Map|Math|Number|Object|Promise|RegExp|Set|String|Symbol|URL|WeakMap|WeakSet|crypto|(Big)?(Int|Uint|Float)\d+(Clamped)?Array)(\.prototype)?\.\w+ is not a function\.?$/
]

// ForkScript materializes unsupported operations as ordinary JS errors inside
// catch blocks. Re-throw its diagnostics to preserve the VM kind and location.
function unsupportedOperation(error: unknown): boolean {
  if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError)) return false
  const text = Object.getOwnPropertyDescriptor(error, "message")?.value
  if (typeof text !== "string") return false
  // This is either a global the VM lacks, such as Proxy, or a misspelled name. Neither is a bug the search found.
  // Reading a variable before its declaration has another message and stays a counterexample.
  if (error instanceof ReferenceError) return text.startsWith("Unknown identifier '")
  if (error instanceof RangeError && text === "Maximum call stack size exceeded") return true
  return vmLimits.some((limit) => limit.test(text))
}

// Prototype identity avoids reading Symbol.toStringTag, which may be a getter.
// Bound generator functions have an ordinary Function prototype, so check the
// iterator returned by the call as well.
const generatorFunction = Object.getPrototypeOf(function* () {})
const asyncGeneratorFunction = Object.getPrototypeOf(async function* () {})
function isGeneratorBody(body: object): boolean {
  const proto: unknown = Object.getPrototypeOf(body)
  return proto === generatorFunction || proto === asyncGeneratorFunction
}
function returnsGenerator(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  const proto: unknown = Object.getPrototypeOf(value)
  const parent: unknown = proto && Object.getPrototypeOf(proto)
  return parent === generatorFunction.prototype || parent === asyncGeneratorFunction.prototype
}

/**
 * Runs one model under `hooks`: builds the `CheckAPI`, runs the model's top level and its actors to completion, and
 * reports each fork and outcome. Call it inside `Fx.use(Fx.handler(Search, ...)).run(...)` with a `prune`
 * clause that calls `discardBranch`, so every allocation here is per branch.
 */
export function runModel(Search: SearchEffect, loadModel: (sites: SiteGuards) => unknown, guard: SearchGuard, hooks: SessionHooks): void {
  const Actor = defineActorEffect()
  const fibers: Array<GuestFiber> = []
  /** Every spawned actor's frame, in spawn order (its index is its `actorId`), finished ones included. */
  const frames: Array<ActorFrame> = []
  let currentActor = "main"
  let currentFrame: ActorFrame | null = null
  // While an actor runs, main is suspended at this join (including the implicit -1).
  // Zero means its return position is unknown, so actor-local reductions are unsafe.
  let activeJoin: number | null = null
  // Fatal errors live above all worlds in the driver. A branch outcome, on
  // the other hand, must be copied with this continuation and never its siblings.
  // Search.prune unwinds finally blocks, which may return or call the API again.
  let terminal: "recording" | "fail" | "pruned" | "truncated" | null = null
  const ended = {}
  const checkActive = () => {
    guard.check()
    if (terminal !== null) throw ended
  }
  let insideAsync = false
  const requireOuter = () => {
    checkActive()
    if (insideAsync) return guard.fatal("Only check.io is available inside exploreAsync. Make choices outside and return failures from the verdict.")
  }
  let stateReader: (() => unknown) | null = null
  let watcher: (() => unknown) | null = null
  let reentrant = false
  const unsafeReads = new Set<number>()
  const push = Array.prototype.push
  const add = Set.prototype.add
  const has = Set.prototype.has
  const descriptor = Object.getOwnPropertyDescriptor
  const sites: SiteGuards = {
    reentrant() { reentrant = true },
    index(site, value) {
      if (typeof value !== "string" && typeof value !== "number") add.call(unsafeReads, site)
      return value
    },
    read(site, receiver, key, method) {
      // Check *before* the read, even before registration. A getter can
      // register a reader itself, delete itself or return different functions.
      if (typeof receiver === "object" && receiver !== null) {
        const own = descriptor(receiver, key)
        if (!method && own && Object.hasOwn(own, "value")) return receiver
        if (method && !own) {
          const proto = Object.getPrototypeOf(receiver)
          const builtin = key === "push" && proto === Array.prototype ? push :
            key === "add" && proto === Set.prototype ? add : undefined
          if (builtin && descriptor(proto, key)?.value === builtin) return receiver
        }
      }
      add.call(unsafeReads, site)
      return receiver
    },
  }

  // A callback can itself perform a choice. The predicate scan's current
  // index and partial runnable set (or the pending projection/verdict) are
  // absent from stateKey. Wait for a stable boundary before reducing again.
  let callbackDepth = 0
  const provisional = <T>(run: () => T): T => {
    callbackDepth++
    try {
      const value = run()
      checkActive()
      return value
    } finally {
      callbackDepth--
    }
  }
  let watching = false
  const snapshot = () => {
    if (!hooks.observe || watcher === null || watching) return undefined
    const atTerminal = terminal !== null
    watching = true
    callbackDepth++
    try {
      const canonical = safeEncodeJson(watcher())
      if (atTerminal) guard.check()
      else checkActive()
      return { canonical }
    } catch (error) {
      // A reader that re-enters the API during terminal recording cannot
      // replace the original outcome or start a new branch.
      if (atTerminal && error === ended) return undefined
      throw error
    } finally {
      callbackDepth--
      watching = false
    }
  }
  const session: Session = {
    trace: [],
    decisions: [],
    branchPath: [],
    actors: [],
    stepBuffer: [],
    snapshot,
  }

  const abortBranch = (): never => guard.perform(Search.prune)

  const prune = (): never => {
    requireOuter()
    terminal = "recording"
    try {
      hooks.prune(session)
      terminal = "pruned"
    } catch (error) {
      return guard.fatal(safeFormatError(error, "Unable to record pruned branch"))
    }
    return abortBranch()
  }

  const visit = (key: string) => {
    checkActive()
    if (hooks.visit?.(key, session)) {
      terminal = "pruned"
      abortBranch()
    }
  }

  const dedup = (key: unknown) => {
    requireOuter()
    const data = provisional(() => encodeKey(key, guard.fatal))
    visit(JSON.stringify(["manual", data]))
  }

  const stateKey = (read: () => unknown) => {
    requireOuter()
    if (typeof read !== "function") return guard.fatal("check.stateKey expects a function. Use check.dedup(key) for a checkpoint.")
    if (stateReader !== null) return guard.fatal("check.stateKey can only be registered once per branch.")
    stateReader = read
  }

  // Frames identify program counters in spawn order. While a predicate is
  // parked, the queue also determines the scan order (including random draws).
  // Without predicates every queued actor is selectable regardless of order.
  const visitState = (kind: string, site: number, label = "", options?: readonly unknown[]) => {
    if (stateReader === null || !hooks.visit) return
    // Site 0 means no source position. -3 marks an expression, a helper or
    // a finally block where the continuation can hold unprojected data.
    // A parked actor or a suspended join carries that restriction with it.
    if (site === 0 || activeJoin === 0 || frames.some(frame => frame.status !== "done" && frame.site === 0)) {
      hooks.skipped?.(true)
      return
    }
    if (callbackDepth > 0) return
    if (reentrant || has.call(unsafeReads, site) || site === -3 || activeJoin === -3 || frames.some(frame =>
      frame.status !== "done" && (frame.site === -3 || (frame.locals !== null && frame.localKey === null)))) {
      hooks.skipped?.(false)
      return
    }
    const actors =
      frames.length === 0
        ? null
        : frames.map((frame) =>
            frame.status === "done" ? [frame.actor, "done", frame.daemon] : [frame.actor, frame.status, frame.site, frame.localKey, frame.daemon],
          )
    const queue = fibers.some(fiber => fiber.condition !== null)
      ? fibers.map(fiber => fiber.frame.actorId)
      : null
    const read = stateReader
    const data = provisional(() => encodeKey(read(), guard.fatal, options))
    if (data === null) {
      hooks.skipped?.(false)
      return
    }
    visit(JSON.stringify([kind, site, activeJoin, label, actors, queue, Fx.randomState(), data]))
  }

  const noteActor = (actor: string) => {
    if (!actor) return
    if (!session.actors.includes(actor)) session.actors.push(actor)
    if (hooks.actor) hooks.actor(actor)
  }

  const fork = (request: ForkRequest): number => {
    checkActive()
    // This local is captured in the continuation. Resume every sibling at its own
    // branch point, including when another branch ran first on a different layer.
    const cursor = Fx.randomState()
    const chosen = hooks.fork(request, session)
    checkActive()
    if (chosen === null) {
      terminal = "truncated"
      return abortBranch()
    }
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
    checkActive()
    if (snapshot !== undefined) entry.snapshot = snapshot
    if (detail !== undefined) entry.detail = detail
    if (fromYield) entry.fromYield = true
    session.stepBuffer.push(session.trace.push(locate(entry, line)) - 1)
  }

  const fail = (message: string, line: number): never => {
    checkActive()
    terminal = "recording"
    try {
      const snapshot = session.snapshot()
      record(snapshot === undefined ? { kind: "assert", message } : { kind: "assert", message, snapshot }, line)
      hooks.fail(message, session)
      terminal = "fail"
    } catch (error) {
      // A failed snapshot or terminal validation must not let the model resume a failed assertion.
      return guard.fatal(safeFormatError(error, "Unable to record assertion failure"))
    }
    return abortBranch()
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

  const testCondition = (condition: () => boolean) => {
    const ready = provisional(condition)
    if (typeof ready !== "boolean") return guard.fatal("waitUntil() predicate must return a boolean")
    return ready
  }

  const finishFrame = (frame: ActorFrame) => {
    frame.status = "done"
    frame.locals = null
    frame.localKey = null
  }

  const dispatch = (line: number, site: number): void => {
    while (fibers.length > 0) {
      const runnable: Array<number> = []
      for (let i = 0; i < fibers.length; i++) {
        const fiber = fibers[i]
        if (fiber === undefined) continue
        if (fiber.condition && !testCondition(fiber.condition)) continue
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
        checkActive()
      } catch (error) {
        // This fiber was removed from the queue. If main catches the throw
        // and joins again, only the survivor can be running at its next step.
        finishFrame(fiber.frame)
        throw error
      } finally {
        currentActor = previousActor
        currentFrame = previousFrame
      }
    }
  }

  const spawnAt = (line: number, actor: string, body: () => void, options?: SpawnOptions, site = line) => {
    enter(line)
    if (typeof actor !== "string" || !actor) return guard.fatal("spawn() expects a nonempty actor name")
    if (typeof body !== "function") return guard.fatal(`spawn("${actor}") expects a function body`)
    if (isGeneratorBody(body)) return guard.fatal(`spawn("${actor}") body must not be a generator. Use a synchronous function and check.yield().`)
    if (options !== undefined && !isPlainObject(options)) {
      return guard.fatal(`spawn("${actor}", body, options) expects an options object`)
    }
    const requestedDaemon = options === undefined ? undefined : provisional(() => options.daemon)
    const daemon = requestedDaemon === undefined ? false : requestedDaemon
    if (typeof daemon !== "boolean") return guard.fatal("spawn() expects a boolean daemon option")
    noteActor(actor)
    const frame: ActorFrame = {
      actorId: frames.length,
      actor,
      line: line > 0 ? line : currentFrame !== null ? currentFrame.line : 0,
      site: site > 0 ? -site - 3 : site,
      daemon,
      status: "yielded",
      locals: null,
      localKey: null,
    }
    frames.push(frame)
    fibers.push({
      actor,
      frame,
      daemon,
      condition: null,
      resume: () => {
        // A resumed actor carries on in the same world, so it must keep the objects and variables it shares with
        // other actors. Isolation here would copy them at every pause. The search's own handler isolates branches,
        // and an actor paused at a fork resumes once in each of them, so this can't be `oneShot`.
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
          }, { isolate: false }),
        ).run(() => {
          const result = body()
          checkActive()
          if (isThenable(result)) {
            return guard.fatal(`spawn("${actor}") body must be synchronous; use yield() instead of await`)
          }
          if (returnsGenerator(result)) return guard.fatal(`spawn("${actor}") body must not be a generator. Use a synchronous function and check.yield().`)
          finishFrame(frame)
        })
      },
    })
  }

  const joinAt = (line: number, site = line) => {
    requireOuter()
    if (currentFrame !== null) return guard.fatal("join() must be called from the top-level model, not inside spawn()")
    drainFibers(line, site)
  }

  const captureLocals = (frame: ActorFrame, vars: unknown, trace: string) => {
    frame.locals = trace
    frame.localKey = null
    if (stateReader === null) return
    try {
      frame.localKey = JSON.stringify(encodeKey(vars, (message) => { throw new Error(message) }))
    } catch {
      // Locals are optional trace data. Don't prune on opaque snapshots.
    }
  }

  const yieldAt = (line: number, event?: string, detail?: unknown, site = line) => {
    enter(line)
    if (currentFrame === null) return guard.fatal("yield() can only be called inside a spawned actor")
    if (event !== undefined && typeof event !== "string") return guard.fatal("yield() expects a string event")
    const encoded = detail === undefined ? undefined : provisional(() => safeEncodeJson(detail))
    if (encoded !== undefined && isPlainObject(detail)) captureLocals(currentFrame, detail, encoded)
    currentFrame.site = site
    currentFrame.status = "yielded"
    if (event !== undefined) logStep(currentActor, event, encoded, line, true)
    guard.perform(Actor.yield, null)
  }

  const waitUntilAt = (line: number, condition: () => boolean, site = line) => {
    enter(line)
    if (currentFrame === null) return guard.fatal("waitUntil() can only be called inside a spawned actor")
    if (typeof condition !== "function") return guard.fatal("waitUntil() expects a predicate function")
    while (!testCondition(condition)) {
      currentFrame.site = site
      currentFrame.status = "waiting"
      guard.perform(Actor.yield, condition)
    }
  }

  const localsAt = (line: number, vars: Record<string, unknown>) => {
    enter(line)
    if (currentFrame === null) return guard.fatal("locals() can only be called inside a spawned actor")
    if (!isPlainObject(vars)) return guard.fatal("locals(...) expects a plain object of variables")
    captureLocals(currentFrame, vars, provisional(() => safeEncodeJson(vars)))
  }

  const stepAt = (line: number, eventOrActor: string, maybeEvent?: string, detail?: unknown, site = line) => {
    enter(line)
    const actor = maybeEvent === undefined ? currentActor : eventOrActor
    const event = maybeEvent === undefined ? eventOrActor : maybeEvent
    if (typeof actor !== "string" || typeof event !== "string") return guard.fatal("step() expects a string actor and event")
    if (stateReader !== null) visitState("step", site, event)
    logStep(actor, event, detail === undefined ? undefined : provisional(() => safeEncodeJson(detail)), line, false)
  }

  const chooseAt = <T>(line: number, label: string, options: ReadonlyArray<T>, site = line): T => {
    enter(line)
    if (typeof label !== "string" || !label) return guard.fatal("choose() and maybe() expect a nonempty label")
    if (!Array.isArray(options) || options.length === 0) {
      return guard.fatal(`choose("${label}") requires at least one option`)
    }
    if (stateReader !== null) visitState("choice", site, label, options)
    if (options.length === 1) return provisional(() => options[0] as T)
    const index = fork({
      kind: "choice",
      prompt: label,
      optionCount: options.length,
      describe: () => Array.from({ length: options.length }, (_, index) => {
        const d = Object.getOwnPropertyDescriptor(options, index)
        return {
          index,
          label: d && Object.hasOwn(d, "value") ? prettyOptionValue(d.value) : "<opaque>",
          actor: null,
          isTrue: d?.value === true,
          isFalse: d?.value === false,
        }
      }),
    })
    const chosen = provisional(() => options[index] as T)
    const value = provisional(() => safeEncodeJson(chosen))
    record({ kind: "choice", label, index, value, optionsCount: options.length }, line)
    if (hooks.forked) {
      const pretty = prettyOptionValue(chosen, value)
      hooks.forked("choice", `${pretty} · ${label}`, pretty, session)
    }
    return chosen
  }

  const io = <T>(label: string, resolve: () => T): Promise<Awaited<T>> => {
    checkActive()
    if (!insideAsync) return guard.fatal("check.io can only be called inside exploreAsync.")
    if (typeof label !== "string" || !label || typeof resolve !== "function") {
      return guard.fatal("check.io expects a nonempty label and a callback.")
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
    if (typeof checkFn !== "function") return guard.fatal("exploreAsync expects a verdict function.")
    if (options !== undefined && !isPlainObject(options)) return guard.fatal("exploreAsync expects an options object.")
    const requested = options === undefined ? undefined : provisional(() => options.maxBranches)
    const maxBranches = requested === undefined ? hooks.maxBranches : requested
    const requestedOrder = options === undefined ? undefined : provisional(() => options.microtaskOrder)
    if (requestedOrder !== undefined && requestedOrder !== "fifo" && requestedOrder !== "adversarial") {
      return guard.fatal("order must be fifo or adversarial.")
    }
    checkActive()
    if (typeof maxBranches !== "number" || !Number.isSafeInteger(maxBranches) || maxBranches < 1) return guard.fatal("Invalid maxBranches")

    if (stateReader !== null) visitState("async", site)
    const replay = hooks.replayAsync?.(session)
    const order = requestedOrder ?? hooks.microtaskOrder ??
      (replay?.schedule.length && !replay.fifoTasks ? "adversarial" : "fifo")
    const fifoTasks = order === "fifo" && (replay?.schedule.length ?? 0) > 0
    if (replay && (replay.index >= (requested === undefined ? Number.MAX_SAFE_INTEGER : maxBranches) ||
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
        let promise: Promise<T>
        try { promise = fn() }
        catch (reason) { return Promise.reject(reason) }
        // Both VMs expose the internal Promise tag without installing reactions.
        // Reject custom tags before toString can invoke a getter or accept a spoof.
        if (!(promise instanceof Promise) || Symbol.toStringTag in promise ||
            Object.prototype.toString.call(promise) !== "[object Promise]") {
          return guard.fatal("exploreAsync work must return a Promise.")
        }
        return promise
      }
      const report = Fx.explorePromisesReport(invoke, {
        maxBranches, order, trace: hooks.observe,
        ...(replay ? { replay: replay.schedule } : {}),
      })
      checkActive()
      const outcomes = report.outcomes
      if (outcomes.length === 0) return guard.fatal("Promise explorer returned no outcomes")
      if (!replay && report.truncated && hooks.asyncTruncated)
        hooks.asyncTruncated(maxBranches, requested !== undefined)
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
      return { jobs, truncated: report.truncated, values: immutable ? Fx.shared(values) : { value: values } }
    }
    const runRegion = () => {
      insideAsync = true
      try {
        return collect()
      } catch (error) {
        return guard.fatal(safeFormatError(error, "Promise exploration failed"))
      } finally {
        insideAsync = false
      }
    }
    const { jobs, values, truncated } = runRegion()
    const index = fork({
      kind: "async",
      prompt: "Async schedule",
      optionCount: jobs.value.length,
      ...(truncated && !replay ? { maxAsyncBranches: maxBranches } : {}),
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
        value: provisional(() => safeEncodeJson(value)),
        jobIndices: outcome.steps?.map((step) => step.jobIndex) ?? [],
        jobLocations: outcome.steps?.map(({ line, column }) =>
          line === undefined || column === undefined ? null : { line, column }
        ) ?? [],
      },
      line,
    )

    if (outcome.rejected) throw value
    const failure = provisional(() => checkFn(value, schedule.slice()))
    if (failure !== null && typeof failure !== "string") return guard.fatal("exploreAsync verdict must return a string or null.")
    if (failure !== null) fail(failure, line)
  }

  const assertAt = (line: number, condition: boolean, message: string) => {
    enter(line)
    if (typeof condition !== "boolean" || typeof message !== "string") {
      return guard.fatal("assert() expects a boolean and a message string")
    }
    if (!condition) fail(message, line)
  }

  const assumeAt = (line: number, condition: boolean) => {
    enter(line)
    if (typeof condition !== "boolean") return guard.fatal("assume() expects a boolean")
    if (!condition) prune()
  }

  const watch = (readState: () => unknown) => {
    requireOuter()
    if (typeof readState !== "function") {
      return guard.fatal("watch(...) expects a function returning the state to snapshot")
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
      checkActive()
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
      return prune()
    }
    watch(readState: () => unknown) {
      watch(readState)
    }
  }

  const api: GuestAPI = {
    __at: Object.assign((line: number, site?: number) => new LineAPI(line, site), { descriptor }),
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
    prune,
    watch,
  }

  const modelFn = loadModel(sites)
  if (typeof modelFn !== "function") {
    return guard.fatal("Model module must export a function (default or named `model`)")
  }
  if (isGeneratorBody(modelFn)) return guard.fatal("Top-level model must not be a generator. Export a synchronous function.")
  try {
    const result = modelFn(api)
    checkActive()
    if (isThenable(result)) {
      return guard.fatal("Top-level model must be synchronous; use spawn() + yield() or exploreAsync()")
    }
    if (returnsGenerator(result)) return guard.fatal("Top-level model must not be a generator. Export a synchronous function.")
    // Implicit join and completion are unique synthetic program counters.
    drainFibers(0, -1)
    checkActive()
    if (stateReader !== null) visitState("complete", -2)
    checkActive()
    hooks.pass(session)
  } catch (error) {
    // An API call in cleanup can reach this boundary even while the original
    // abort is unwinding. Its outcome has already been recorded exactly once.
    guard.check()
    if (terminal === "recording") return guard.fatal("Unable to record branch outcome")
    if (terminal !== null) return
    // Before the first fork there is no schedule to replay. Keep the VM's
    // original diagnostic and location for unconditional model errors.
    if (session.decisions.length === 0 || unsupportedOperation(error)) throw error
    terminal = "fail"
    const stack = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "stack")?.value : undefined
    // Formatting a thrown object via String could call back into the model.
    const message = typeof stack === "string" && stack ? modelErrorMessage(stack.split("\n    at ")[0] ?? stack)
      : error !== null && (typeof error === "object" || typeof error === "function") ? safeEncodeJson(error) : String(error)
    guard.check()
    hooks.fail(`Uncaught ${message}`, session, typeof stack === "string" ? stack : "")
  }
}
