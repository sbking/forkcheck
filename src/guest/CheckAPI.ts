/** Options for `CheckAPI.spawn`. */
export interface SpawnOptions {
  /**
   * The actor may be left blocked in `waitUntil` when the system goes quiet (an idle consumer), instead of that
   * counting as a deadlock. Defaults to `false`.
   */
  readonly daemon?: boolean
}

export interface ExploreAsyncOptions {
  /** Defaults to the outer branch limit. */
  readonly maxBranches?: number
  /** FIFO follows enqueue order. Adversarial mode can produce schedules impossible in JS. */
  readonly microtaskOrder?: "fifo" | "adversarial"
}

/** A model receives this API as its argument. Exploration stops at the configured search limits. */
export interface CheckAPI {
  /**
   * Spawn a concurrent actor fiber. Each actor runs with its own live call
   * stack and local variables. Actors can switch at `check.yield()` and when
   * a `check.waitUntil(...)` condition is false.
   *
   * Pass `{ daemon: true }` for an actor that may legitimately be left waiting
   * when the system goes quiet, such as a queue consumer blocked in
   * `check.waitUntil(() => queue.length > 0)` after the last message was taken
   * by another consumer. See `join()`.
   */
  spawn(actor: string, body: () => void, options?: SpawnOptions): void

  /**
   * Run every spawned actor, across every interleaving, until none can run,
   * then return. Called automatically when the model returns if omitted.
   *
   * - **Completion:** every actor finished. `join()` returns.
   * - **Quiescence:** the actors left are all blocked in `check.waitUntil(...)`
   *   on a condition that is false, and nothing else can run to change it.
   *   - If every blocked actor is a daemon, the system is idle: `join()`
   *     returns and the daemons stay parked. A later `join()` resumes any whose
   *     condition has since become true; daemons still blocked when the model
   *     returns are discarded without failing the branch.
   *   - If any blocked actor is an ordinary actor, it can never finish, so the
   *     branch fails as a deadlock: an assertion failure naming those actors,
   *     with the usual counterexample trace. `join()` does not return.
   *
   * So after `join()` returns, every ordinary actor has finished.
   */
  join(): void

  /**
   * Yield control from the current actor so other actors can interleave here.
   * Optionally records a timeline step on the current actor's swimlane first.
   * A plain-object `detail` such as `{ loaded }` also becomes the actor's
   * captured locals while it is suspended (see `locals`).
   */
  yield(event?: string, detail?: unknown): void

  /**
   * Snapshot the current actor's local variables onto its live frame, as in
   * `check.locals({ token, attempt })`. Every later trace event shows them on
   * this actor's frame until the next snapshot or the actor finishes. A
   * plain-object `detail` passed to `check.yield(event, detail)` is snapshotted
   * the same way. Project live objects in stateKey if another actor can
   * change them or if their identity relative to other projected data matters.
   */
  locals(vars: Record<string, unknown>): void

  /**
   * Continue immediately if `condition()` is true. Otherwise suspend the actor
   * until the condition holds. Use `yield()` for an unconditional pause. An actor still
   * blocked here when no actor can run is idle (a daemon) or deadlocked (any
   * other actor); see `join()`.
   */
  waitUntil(condition: () => boolean): void

  /**
   * Record a labeled event in the execution timeline (and snapshot watched
   * state). Pass `(event)` to log on the current actor, or `(actor, event, detail?)`
   * to log on a specific swimlane such as `"storage"` or `"cache"`.
   */
  step(event: string): void
  step(actor: string, event: string, detail?: unknown): void

  /**
   * Nondeterministically pick one value from `options`. ForkScript explores
   * every option with isolated Copy-on-Write mutable state.
   */
  choose<T>(label: string, options: readonly T[]): T

  /**
   * Nondeterministic boolean (`false` then `true`) for fault injection:
   * crashes, packet drops, lease expiries, retries, timeouts.
   */
  maybe(label: string): boolean

  /** Inside exploreAsync, run this callback when its I/O arrives, after ready microtasks drain. */
  io<T>(label: string, resolve: () => T): Promise<Awaited<T>>

  /**
   * Explore I/O arrivals with FIFO microtasks by default. The schedule lists picks between
   * competing arrivals and, in adversarial mode, competing ready jobs. A rejected
   * schedule throws its reason on that branch and skips the verdict.
   */
  exploreAsync<T>(
    fn: () => Promise<T>,
    check: (value: T, schedule: number[]) => string | null,
    options?: ExploreAsyncOptions,
  ): void

  /**
   * Assert a safety invariant at any point in any actor. A false condition
   * ends the current branch and records a replayable counterexample.
   */
  assert(condition: boolean, message: string): void

  /**
   * Discard the current branch without recording a failure.
   */
  assume(condition: boolean): void

  /** Discard this branch, like assume(false). */
  prune(): never

  /**
   * Memoize a pure state projection at choices, steps, scheduler turns and completion.
   * Include all data affecting future behavior, including hidden locals, live
   * operands, loop counters, helper arguments and caller positions. Register the
   * reader once. Use acyclic plain data. The projection and choice options
   * together preserve property order and shared references.
   * Use dedup(key) for explicit checkpoints.
   */
  stateKey(read: () => unknown): void

  /**
   * Supply the entire key, including the actor and position in its work.
   * A repeat can end the current branch without checking the rest of it.
   */
  dedup(key: unknown): void

  /**
   * Register a reader for shared state so every step and assertion failure
   * automatically captures a snapshot and computes field-by-field diffs.
   */
  watch(readState: () => unknown): void
}
