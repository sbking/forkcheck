import type { Config, Layer } from "effect"

import type { RustRunnerError } from "./domain/errors/rust-runner-error.ts"
import { ForkCheckNodeLayer as node } from "./node.ts"
import type { ForkCheckEngine } from "./services/fork-check-engine.ts"

export { ModelFileError } from "./domain/errors/model-file-error.ts"

export { ForkCheckEngine } from "./services/fork-check-engine.ts"

export { RustRunner } from "./services/rust-runner.ts"

export type { RustExecuteOptions } from "./services/rust-runner.ts"

export type { CheckAPI, ExploreAsyncOptions, SpawnOptions } from "./public.ts"

export {
  ActorFrame,
  ActorFrameStatus,
  ActorId,
  ActorLocal,
  ActorName,
  BranchBudget,
  BranchPath,
  CheckConfigError,
  CheckMetrics,
  CheckOptions,
  CheckResult,
  CheckStatus,
  Counterexample,
  DecisionIndex,
  DepthLimit,
  EncodedTree,
  ExpansionNode,
  ForkCheckBrowserLayer,
  ForkKind,
  ForkOption,
  GuestCompileError,
  GuestExecutionError,
  GuestProtocolError,
  MissingModelExportError,
  ModelId,
  ModelSyntaxError,
  PathInspection,
  PrefixExpansion,
  PrefixStat,
  PrefixStats,
  ProbeResult,
  RustRunnerError,
  Scenario,
  ScenarioDiff,
  ScenarioMeta,
  ScenarioVariant,
  SliceOptions,
  SnapshotDiff,
  SourceCheckEngine,
  SourceLine,
  SourceLocation,
  SpineData,
  SpineFork,
  SpineStep,
  Strategy,
  TerminalKind,
  TraceEvent,
  TreeNode,
  TreeNodeKind,
  TruncationReason,
  UnknownModelError,
  UnsupportedImportError,
  Variant,
  VmBudgetExceededError,
  VmExecutionError,
  VmKind,
} from "./schemas.ts"

export type { CheckError, CheckOptionsInput, SliceOptionsInput, SourceChecks } from "./schemas.ts"

export const ForkCheckNodeLayer: Layer.Layer<ForkCheckEngine, Config.ConfigError | RustRunnerError> = node
