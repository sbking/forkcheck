import type { Continuation } from "forkscript/effect"

import type { CheckAPI } from "../CheckAPI.ts"
import type { defineSearchEffect } from "./effects.ts"

export type SearchEffect = ReturnType<typeof defineSearchEffect>

export type ForkKind = "choice" | "schedule" | "async"
export type Snapshot = { readonly canonical: string }
export type FrameStatus = "running" | "yielded" | "waiting" | "done"

export interface BranchRequest {
  readonly kind: ForkKind
  readonly optionCount: number
  readonly replayCursor: number
  readonly depth: number
  readonly statId: number
}

/**
 * One spawned actor's live frame, as a trace event snapshots it. `actorId` is the actor's spawn index, which tells two
 * actors with the same name apart. `locals` is the JSON text of an `EncodedTree`.
 */
export type FrameSnapshot = {
  actorId: number
  actor: string
  line: number
  status: FrameStatus
  locals?: string
}

/** Where an event happened: its 1-based model line, when known, and every spawned actor's frame at that moment. */
export type Located = { line?: number; frames?: Array<FrameSnapshot> }

/** A logged step; `fromYield` marks one `check.yield(event)` logged as it suspended its actor. */
export type Step = {
  kind: "step"
  actor: string
  event: string
  detail?: string
  fromYield?: boolean
  snapshot?: Snapshot
} & Located

export type AsyncLocation = { line: number; column: number }
export type TraceEvent =
  | Step
  | ({ kind: "choice"; label: string; index: number; value: string; optionsCount: number } & Located)
  | ({ kind: "schedule"; actor: string; actorId: number; index: number; readyActors: Array<string> } & Located)
  | ({ kind: "async"; rejected?: true; microtaskOrder: "fifo" | "adversarial"; taskLabels?: Array<string | null>; schedule: Array<number>; value: string; jobIndices: number[]; jobLocations: Array<AsyncLocation | null> } & Located)
  | ({ kind: "assert"; message: string; snapshot?: Snapshot } & Located)

export interface ForkOption {
  readonly index: number
  readonly label: string
  readonly actor: string | null
  readonly isTrue: boolean
  readonly isFalse: boolean
}

export interface ForkRequest {
  readonly kind: ForkKind
  readonly prompt: string
  readonly optionCount: number
  /** The async scheduler has more leaves than the options listed here. */
  readonly maxAsyncBranches?: number
  /** The options' labels, built only for the operations that show them. */
  readonly describe: () => Array<ForkOption>
}

/** One branch's state. The kernel allocates it inside the search handler, so every branch gets its own copy. */
export interface Session {
  readonly trace: Array<TraceEvent>
  /**
   * The serialized replay cursor: every fork's index, plus each async fork's schedule length and microtask indices.
   * `ForkCheckEngine.replay` reads it back; it is never a depth.
   */
  readonly decisions: Array<number>
  /** One index per fork taken: the branch's logical depth (`branchPath.length`) is what `maxDepth` limits. */
  readonly branchPath: Array<number>
  readonly actors: Array<string>
  /** Trace indices of the steps logged since the last fork. */
  stepBuffer: Array<number>
  readonly snapshot: () => Snapshot | undefined
}

export interface SessionHooks {
  /** Whether to record trace events and watched-state snapshots. */
  readonly observe: boolean
  /** Returns a decision, or null after recording a bound. Only the kernel unwinds a branch. */
  readonly fork: (request: ForkRequest, session: Session) => number | null
  /** Called after a fork's decision and trace event are recorded. */
  readonly forked?: (kind: ForkKind, edgeLabel: string, label: string, session: Session) => void
  /** In replay, the async schedule to drive `exploreAsync` with instead of exploring every interleaving. */
  readonly replayAsync?: (session: Session) => { index: number; schedule: number[]; fifoTasks: boolean }
  readonly asyncCoverage?: (order: "fifo" | "adversarial", deterministic: boolean) => void
  readonly microtaskOrder?: "fifo" | "adversarial" | undefined
  readonly maxBranches: number
  readonly asyncTruncated?: (limit: number, overridden: boolean) => void
  readonly skipped?: (unknownSite: boolean) => void
  /** True if the driver recorded a duplicate-state prune. */
  readonly visit?: (key: string, session: Session) => boolean
  /**
   * `exploreAsync`'s microtask scheduler captured `captured` continuations (one per schedule point it reached), resumed
   * `resumed` of them, and forked `worlds` copy-on-write worlds (resumes at schedule points with more than one ready
   * job).
   */
  readonly asyncCounted?: (captured: number, resumed: number, worlds: number) => void
  readonly depthChanged?: (session: Session) => void
  readonly actor?: (name: string) => void
  /** A spawned actor yielded or resumed. */
  readonly captured?: () => void
  readonly resumed?: () => void
  /** A failed assertion or an uncaught exception on a chosen path. */
  readonly fail: (message: string, session: Session, exceptionStack?: string) => void
  /** `check.assume(false)`; the kernel aborts the branch afterwards. */
  readonly prune: (session: Session) => void
  /** The model ran to the end with every actor drained. */
  readonly pass: (session: Session) => void
}

/** A spawned actor's live frame: the model line it last reached, what it is doing, and its last captured locals. */
export interface ActorFrame {
  /** The actor's spawn index in its branch: stable, and distinct for two actors spawned with the same name. */
  readonly actorId: number
  readonly actor: string
  /** 1-based model line of the actor's latest instrumented call (its spawn line before it starts); 0 unknown. */
  line: number
  site: number
  readonly daemon: boolean
  status: FrameStatus
  /** JSON text of the `EncodedTree` of the actor's latest `locals(...)` or plain-object `yield` detail. */
  locals: string | null
  /** Lossless key of the captured snapshot. null with non-null locals disables reduction. */
  localKey: string | null
}

/** The model API as the kernel builds it: `CheckAPI` plus the call-site line hook the model compiler injects. */
export type GuestAPI = CheckAPI & {
  __at(line: number, site?: number): GuestAPI
}

export interface GuestFiber {
  readonly actor: string
  readonly frame: ActorFrame
  /** A daemon may be left blocked in `waitUntil` when the system goes quiet; see `CheckAPI.join`. */
  readonly daemon: boolean
  readonly condition: (() => boolean) | null
  readonly resume: () => void
}

export interface QueuedBranch {
  readonly continuation: Continuation<number, void>
  readonly optionCount: number
  readonly kind: ForkKind
  readonly statId: number
}

export interface ExploreConfig {
  readonly strategy: "hybrid" | "bfs" | "dfs"
  readonly microtaskOrder?: "fifo" | "adversarial" | undefined
  readonly maxBranches: number
  readonly maxDepth: number
  readonly maxCounterexamples: number
  readonly findAll: boolean
  /** Replays exactly these decisions instead of searching. */
  readonly replayDecisions: Array<number> | null
  /** Forces the first fork choices, rooting the search at this branch path. */
  readonly prefix: Array<number>
  readonly recordTree: boolean
  readonly maxTreeNodes: number
  readonly maxStatNodes: number
}

export interface InspectConfig {
  readonly microtaskOrder?: "fifo" | "adversarial" | undefined
  readonly maxBranches: number
  readonly branchPath: Array<number>
  readonly maxDepth: number
}

export interface ExpandConfig {
  readonly microtaskOrder?: "fifo" | "adversarial" | undefined
  readonly maxBranches: number
  readonly prefix: Array<number>
  readonly maxNodes: number
  readonly maxDepth: number
}
