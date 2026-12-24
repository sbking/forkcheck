import { Schema } from "effect"

import { SourceLocation } from "../runtime/source-location.ts"
import { ActorName, BranchPath, DecisionIndex } from "./model.ts"

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export type EncodedTree =
  | readonly ["null"]
  | readonly ["undefined"]
  | readonly ["hole"]
  | readonly ["string", string]
  | readonly ["boolean", boolean]
  | readonly ["number", string]
  | readonly ["bigint", string]
  | readonly ["opaque", string]
  | readonly ["array", readonly EncodedTree[]]
  | readonly ["set", readonly EncodedTree[]]
  | readonly ["map", readonly (readonly [EncodedTree, EncodedTree])[]]
  | readonly ["object", readonly (readonly [string, EncodedTree])[]]

const Tree: Schema.Codec<EncodedTree> = Schema.suspend((): Schema.Codec<EncodedTree> => EncodedTree)

export const EncodedTree: Schema.Codec<EncodedTree> = Schema.Union([
  Schema.Tuple([Schema.Literal("null")]),
  Schema.Tuple([Schema.Literal("undefined")]),
  Schema.Tuple([Schema.Literal("hole")]),
  Schema.Tuple([Schema.Literal("string"), Schema.String]),
  Schema.Tuple([Schema.Literal("boolean"), Schema.Boolean]),
  Schema.Tuple([Schema.Literal("number"), Schema.String]),
  Schema.Tuple([Schema.Literal("bigint"), Schema.String]),
  Schema.Tuple([Schema.Literal("opaque"), Schema.String]),
  Schema.Tuple([Schema.Literal("array"), Schema.Array(Tree)]),
  Schema.Tuple([Schema.Literal("set"), Schema.Array(Tree)]),
  Schema.Tuple([Schema.Literal("map"), Schema.Array(Schema.Tuple([Tree, Tree]))]),
  Schema.Tuple([Schema.Literal("object"), Schema.Array(Schema.Tuple([Schema.String, Tree]))]),
])

export const EncodedTreeJson = Schema.fromJsonString(EncodedTree)

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const GuestSnapshot = Schema.Struct({ canonical: Schema.String })

export type GuestSnapshot = typeof GuestSnapshot.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const SnapshotDiff = Schema.Struct({
  canonical: Schema.String,
  diffs: Schema.Array(Schema.String),
})

export type SnapshotDiff = typeof SnapshotDiff.Type

export const ActorId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const SourceLine = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ActorFrameStatus = Schema.Literals(["running", "yielded", "waiting", "done"])

export type ActorFrameStatus = typeof ActorFrameStatus.Type

const actorFrame = <L extends Schema.Top>(locals: L) =>
  Schema.Struct({
    actorId: ActorId,
    actor: ActorName,
    line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    status: ActorFrameStatus,
    locals: Schema.optionalKey(locals),
  })

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const GuestActorFrame = actorFrame(Schema.String)

export type GuestActorFrame = typeof GuestActorFrame.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ActorLocal = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  tree: EncodedTree,
})

export type ActorLocal = typeof ActorLocal.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ActorFrame = actorFrame(Schema.Array(ActorLocal))

export type ActorFrame = typeof ActorFrame.Type

const traceEvents = <S extends Schema.Top, F extends Schema.Top>(snapshot: S, frame: F) => {
  const located = {
    line: Schema.optionalKey(SourceLine),
    frames: Schema.optionalKey(Schema.Array(frame)),
  }

  const Step = Schema.Struct({
    kind: Schema.Literal("step"),
    actor: ActorName,
    event: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    fromYield: Schema.optionalKey(Schema.Boolean),
    snapshot: Schema.optionalKey(snapshot),
    ...located,
  })

  const Choice = Schema.Struct({
    kind: Schema.Literal("choice"),
    label: Schema.String,
    index: DecisionIndex,
    value: Schema.String,
    optionsCount: Schema.Int,
    ...located,
  })

  const ScheduleStep = Schema.Struct({
    kind: Schema.Literal("schedule"),
    actor: ActorName,
    actorId: ActorId,
    index: DecisionIndex,
    readyActors: Schema.Array(ActorName),
    ...located,
  })

  const Async = Schema.Struct({
    kind: Schema.Literal("async"),
    rejected: Schema.optionalKey(Schema.Literal(true)),
    schedule: Schema.Array(Schema.Int),
    microtaskOrder: Schema.optionalKey(Schema.Literals(["fifo", "adversarial"])),
    taskLabels: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.String))),
    jobIndices: Schema.optionalKey(Schema.Array(Schema.Natural)),
    jobLocations: Schema.optionalKey(Schema.Array(Schema.NullOr(SourceLocation))),
    value: Schema.String,
    ...located,
  })

  const Assert = Schema.Struct({
    kind: Schema.Literal("assert"),
    message: Schema.String,
    snapshot: Schema.optionalKey(snapshot),
    ...located,
  })

  return { Step, Event: Schema.Union([Step, Choice, ScheduleStep, Async, Assert]) }
}

const guestTrace = traceEvents(GuestSnapshot, GuestActorFrame)

const hostTrace = traceEvents(SnapshotDiff, ActorFrame)

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const GuestTraceEvent = guestTrace.Event

export type GuestTraceEvent = typeof GuestTraceEvent.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const TraceEvent = hostTrace.Event

export type TraceEvent = typeof TraceEvent.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const SpineStep = hostTrace.Step

export type SpineStep = typeof SpineStep.Type

const counterexample = <E extends Schema.Top, F extends Schema.Struct.Fields>(event: E, extra: F) =>
  Schema.Struct({
    ...extra,
    message: Schema.String,
    depth: Schema.Int,
    decisions: BranchPath,
    branchPath: BranchPath,
    actors: Schema.Array(ActorName),
    trace: Schema.Array(event),
  })

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const GuestCounterexample = counterexample(GuestTraceEvent, {
  exceptionStack: Schema.optionalKey(Schema.String),
})

export type GuestCounterexample = typeof GuestCounterexample.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const Counterexample = counterexample(TraceEvent, {
  exception: Schema.optionalKey(Schema.Literal(true)),
  modelLocation: Schema.optionalKey(SourceLocation),
})

export type Counterexample = typeof Counterexample.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const TreeNodeKind = Schema.Literals(["root", "choice", "schedule", "pass", "fail", "pruned", "truncated"])

export type TreeNodeKind = typeof TreeNodeKind.Type

const treeNode = <E extends Schema.Top>(event: E) =>
  Schema.Struct({
    id: Schema.Int,
    parentId: Schema.NullOr(Schema.Int),
    kind: TreeNodeKind,
    edgeLabel: Schema.String,
    label: Schema.String,
    depth: Schema.Int,
    decisions: BranchPath,
    message: Schema.optionalKey(Schema.String),
    trace: Schema.optionalKey(Schema.Array(event)),
  })

export const GuestTreeNode = treeNode(GuestTraceEvent)

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const TreeNode = treeNode(TraceEvent)

export type TreeNode = typeof TreeNode.Type

const OutcomeCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const PrefixStat = Schema.Struct({
  pass: OutcomeCount,
  fail: OutcomeCount,
  pruned: OutcomeCount,
  trunc: OutcomeCount,
  failPath: Schema.NullOr(BranchPath),
})

export type PrefixStat = typeof PrefixStat.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const PrefixStats = Schema.Record(Schema.String, PrefixStat)

export type PrefixStats = typeof PrefixStats.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ForkKind = Schema.Literals(["choice", "schedule", "async"])

export type ForkKind = typeof ForkKind.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ForkOption = Schema.Struct({
  index: DecisionIndex,
  label: Schema.String,
  actor: Schema.NullOr(ActorName),
  isTrue: Schema.Boolean,
  isFalse: Schema.Boolean,
})

export type ForkOption = typeof ForkOption.Type

const spineFork = <St extends Schema.Top, Sn extends Schema.Top>(step: St, snapshot: Sn) =>
  Schema.Struct({
    depth: Schema.Int,
    kind: ForkKind,
    prompt: Schema.String,
    chosenIndex: DecisionIndex,
    prefixBefore: BranchPath,
    prefixAfter: BranchPath,
    options: Schema.Array(ForkOption),
    maxAsyncBranches: Schema.optionalKey(Schema.Natural),
    stepsBefore: Schema.Array(step),
    snapshotBefore: Schema.optionalKey(snapshot),
    traceIndex: Schema.Int,
  })

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const TerminalKind = Schema.Literals(["pass", "fail", "pruned", "truncated"])

export type TerminalKind = typeof TerminalKind.Type

const spineData = <St extends Schema.Top, Sn extends Schema.Top, E extends Schema.Top>(
  step: St,
  snapshot: Sn,
  event: E
) =>
  Schema.Struct({
    actors: Schema.Array(ActorName),
    spine: Schema.Array(spineFork(step, snapshot)),
    terminal: Schema.Struct({
      kind: TerminalKind,
      message: Schema.String,
      stepsBefore: Schema.Array(step),
      snapshot: Schema.optionalKey(snapshot),
      decisions: BranchPath,
      branchPath: BranchPath,
    }),
    trace: Schema.Array(event),
  })

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const GuestSpineData = spineData(Schema.Int, GuestSnapshot, GuestTraceEvent)

export type GuestSpineData = typeof GuestSpineData.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const SpineFork = spineFork(SpineStep, SnapshotDiff)

export type SpineFork = typeof SpineFork.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const SpineData = spineData(SpineStep, SnapshotDiff, TraceEvent)

export type SpineData = typeof SpineData.Type

export const ExpansionNodeKind = Schema.Literals([
  "pending",
  "choice",
  "schedule",
  "async",
  "pass",
  "fail",
  "pruned",
  "truncated",
])

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ExpansionNode = Schema.Struct({
  key: Schema.String,
  parentKey: Schema.NullOr(Schema.String),
  branchPath: BranchPath,
  depth: Schema.Int,
  kind: ExpansionNodeKind,
  edgeLabel: Schema.String,
  prompt: Schema.String,
  actor: Schema.NullOr(ActorName),
  isTrue: Schema.Boolean,
  isFalse: Schema.Boolean,
  message: Schema.String,
  childrenCount: Schema.Int,
  maxAsyncBranches: Schema.optionalKey(Schema.Natural),
  expanded: Schema.Boolean,
})

export type ExpansionNode = typeof ExpansionNode.Type
