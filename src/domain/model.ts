import { Effect, Schema } from "effect"

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ModelId = Schema.NonEmptyString.pipe(Schema.brand("ModelId"))

export type ModelId = typeof ModelId.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ActorName = Schema.String.pipe(Schema.brand("ActorName"))

export type ActorName = typeof ActorName.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const DecisionIndex = Schema.Natural.pipe(Schema.brand("DecisionIndex"))

export type DecisionIndex = typeof DecisionIndex.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const BranchBudget = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand("BranchBudget"))

export type BranchBudget = typeof BranchBudget.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const DepthLimit = Schema.Natural.pipe(Schema.brand("DepthLimit"))

export type DepthLimit = typeof DepthLimit.Type

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const BranchPath = Schema.Array(DecisionIndex)

export type BranchPath = typeof BranchPath.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const Strategy = Schema.Literals(["hybrid", "bfs", "dfs"])

export type Strategy = typeof Strategy.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const VmKind = Schema.Literals(["auto", "ts", "rust"])

export type VmKind = typeof VmKind.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const Variant = Schema.Literals(["buggy", "fixed"])

export type Variant = typeof Variant.Type

const runtimeOptions = {
  microtaskOrder: Schema.optionalKey(Schema.Literals(["fifo", "adversarial"])),
  maxLiveObjects: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(4_294_901_759))),
  seed: Schema.optionalKey(Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))),
  nowMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: -8_640_000_000_000_000, maximum: 8_640_000_000_000_000 }))
  ),
}

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const CheckOptions = Schema.Struct({
  vm: VmKind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("auto" as const))),
  strategy: Strategy.pipe(Schema.withDecodingDefaultKey(Effect.succeed("hybrid" as const))),
  maxBranches: BranchBudget.pipe(Schema.withDecodingDefaultKey(Effect.succeed(4096))),
  maxDepth: DepthLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(48))),
  maxCounterexamples: PositiveInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))),
  allowVacuous: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  ...runtimeOptions,
  findAll: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  recordTree: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  maxTreeNodes: PositiveInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(240))),
  maxStatNodes: PositiveInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(8192))),
  timeoutMs: PositiveInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(60_000))),
})

export type CheckOptions = typeof CheckOptions.Type

export type CheckOptionsInput = typeof CheckOptions.Encoded

export type ReplayOptions = Pick<CheckOptionsInput, "vm" | "timeoutMs" | keyof typeof runtimeOptions>

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const SliceOptions = Schema.Struct({
  ...runtimeOptions,
  vm: VmKind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("auto" as const))),
  maxDepth: DepthLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(48))),
  maxBranches: BranchBudget.pipe(Schema.withDecodingDefaultKey(Effect.succeed(400))),
  maxNodes: PositiveInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(24))),
  timeoutMs: PositiveInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(10_000))),
})

export type SliceOptions = typeof SliceOptions.Type

export type SliceOptionsInput = typeof SliceOptions.Encoded

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ScenarioMeta = Schema.Struct({
  id: ModelId,
  name: Schema.NonEmptyString,
  blurb: Schema.NonEmptyString,
})

export type ScenarioMeta = typeof ScenarioMeta.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ScenarioVariant = Schema.Struct({
  variant: Variant,
  file: Schema.NonEmptyString,
  summary: Schema.NonEmptyString,
  source: Schema.NonEmptyString,
})

export type ScenarioVariant = typeof ScenarioVariant.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ScenarioDiff = Schema.Struct({
  unified: Schema.String,
  buggyLines: Schema.Array(Schema.Int),
  fixedLines: Schema.Array(Schema.Int),
})

export type ScenarioDiff = typeof ScenarioDiff.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const Scenario = Schema.Struct({
  meta: ScenarioMeta,
  buggy: ScenarioVariant,
  fixed: ScenarioVariant,
  diff: ScenarioDiff,
})

export type Scenario = typeof Scenario.Type
