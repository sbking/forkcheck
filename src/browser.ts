import { Effect } from "effect"

import type { CheckOptionsInput } from "./domain/model.ts"
import type { CheckResult } from "./domain/result.ts"
import { ForkCheckBrowserLayer, SourceCheckEngine } from "./services/source-check-engine.ts"

export { agentGuide, findScenario, formatResult, scenarios, variantOf } from "./public.ts"

export type { CheckAPI, SpawnOptions } from "./public.ts"

export {
  CheckConfigError,
  CheckMetrics,
  CheckOptions,
  CheckResult,
  CheckStatus,
  Counterexample,
  ForkCheckBrowserLayer,
  GuestCompileError,
  GuestExecutionError,
  GuestProtocolError,
  MissingModelExportError,
  ModelSyntaxError,
  Scenario,
  ScenarioVariant,
  SourceCheckEngine,
  TraceEvent,
  UnsupportedImportError,
  Variant,
  VmBudgetExceededError,
} from "./schemas.ts"

export type { CheckError, CheckOptionsInput, SliceOptionsInput, SourceChecks } from "./schemas.ts"

export const checkSource = (source: string, options?: CheckOptionsInput): Promise<CheckResult> =>
  Effect.runPromise(
    SourceCheckEngine.use((engine) => engine.checkSource(source, options)).pipe(Effect.provide(ForkCheckBrowserLayer))
  )

export const replay = (source: string, decisions: readonly number[]): Promise<CheckResult> =>
  Effect.runPromise(
    SourceCheckEngine.use((engine) => engine.replay(source, decisions)).pipe(Effect.provide(ForkCheckBrowserLayer))
  )
