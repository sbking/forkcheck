import { Effect } from "effect"

import type { CheckOptionsInput, ReplayOptions } from "./domain/model.ts"
import type { CheckResult } from "./domain/result.ts"
import { ForkCheckNodeLayer } from "./node.ts"
import { ForkCheckEngine } from "./services/fork-check-engine.ts"

export type { CheckOptionsInput, ReplayOptions, Scenario, ScenarioVariant, Variant, VmKind } from "./domain/model.ts"

export type { CheckResult, CheckStatus } from "./domain/result.ts"

export type { Counterexample, TraceEvent } from "./domain/trace.ts"

export { agentGuide, findScenario, formatResult, scenarios, variantOf } from "./public.ts"

export type { CheckAPI, ExploreAsyncOptions, SpawnOptions } from "./public.ts"

export const checkSource = (source: string, options?: CheckOptionsInput): Promise<CheckResult> =>
  Effect.runPromise(
    ForkCheckEngine.use((engine) => engine.checkSource(source, options)).pipe(Effect.provide(ForkCheckNodeLayer))
  )

export const checkFile = (path: string, options?: CheckOptionsInput): Promise<CheckResult> =>
  Effect.runPromise(
    ForkCheckEngine.use((engine) => engine.checkFile(path, options)).pipe(Effect.provide(ForkCheckNodeLayer))
  )

export const replay = (source: string, decisions: readonly number[], options?: ReplayOptions): Promise<CheckResult> =>
  Effect.runPromise(
    ForkCheckEngine.use((engine) => engine.replay(source, decisions, options)).pipe(Effect.provide(ForkCheckNodeLayer))
  )

export const replayFile = (path: string, decisions: readonly number[], options?: ReplayOptions): Promise<CheckResult> =>
  Effect.runPromise(
    ForkCheckEngine.use((engine) => engine.replayFile(path, decisions, options)).pipe(
      Effect.provide(ForkCheckNodeLayer)
    )
  )
