export { CheckConfigError } from "./domain/errors/check-config-error.ts"

export { GuestCompileError } from "./domain/errors/guest-compile-error.ts"

export { GuestExecutionError } from "./domain/errors/guest-execution-error.ts"

export { GuestProtocolError } from "./domain/errors/guest-protocol-error.ts"

export { RustRunnerError } from "./domain/errors/rust-runner-error.ts"

export { UnknownModelError } from "./domain/errors/unknown-model-error.ts"

export {
  ActorName,
  BranchBudget,
  BranchPath,
  CheckOptions,
  DecisionIndex,
  DepthLimit,
  ModelId,
  Scenario,
  ScenarioDiff,
  ScenarioMeta,
  ScenarioVariant,
  SliceOptions,
  Strategy,
  Variant,
  VmKind,
} from "./domain/model.ts"

export type { CheckOptionsInput, ReplayOptions, SliceOptionsInput } from "./domain/model.ts"

export {
  CheckMetrics,
  CheckResult,
  CheckStatus,
  PathInspection,
  PrefixExpansion,
  ProbeResult,
  TruncationReason,
} from "./domain/result.ts"

export {
  ActorFrame,
  ActorFrameStatus,
  ActorId,
  ActorLocal,
  Counterexample,
  EncodedTree,
  ExpansionNode,
  ForkKind,
  ForkOption,
  PrefixStat,
  PrefixStats,
  SnapshotDiff,
  SourceLine,
  SpineData,
  SpineFork,
  SpineStep,
  TerminalKind,
  TraceEvent,
  TreeNode,
  TreeNodeKind,
} from "./domain/trace.ts"

export type { CheckError, SourceChecks } from "./services/source-check-engine.ts"

export { ForkCheckBrowserLayer, SourceCheckEngine } from "./services/source-check-engine.ts"

export { MissingModelExportError } from "./runtime/missing-model-export-error.ts"

export { ModelSyntaxError } from "./runtime/model-syntax-error.ts"

export { SourceLocation } from "./runtime/source-location.ts"

export { UnsupportedImportError } from "./runtime/unsupported-import-error.ts"

export { VmBudgetExceededError } from "./runtime/vm-budget-exceeded-error.ts"

export { VmExecutionError } from "./runtime/vm-execution-error.ts"
