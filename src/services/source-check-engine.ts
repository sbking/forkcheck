import { Context, Duration, Effect, Layer, Match, Option, pipe, Predicate, Schema } from "effect"

import { annotateCounterexample, annotateSpine, annotateTrace, buildPrefixStats } from "../domain/annotate.ts"
import { CheckConfigError } from "../domain/errors/check-config-error.ts"
import { GuestCompileError } from "../domain/errors/guest-compile-error.ts"
import { GuestExecutionError } from "../domain/errors/guest-execution-error.ts"
import { GuestProtocolError } from "../domain/errors/guest-protocol-error.ts"
import { RustRunnerError } from "../domain/errors/rust-runner-error.ts"
import { UnknownModelError } from "../domain/errors/unknown-model-error.ts"
import { BranchPath, CheckOptions, SliceOptions } from "../domain/model.ts"
import type { CheckOptionsInput, ReplayOptions, SliceOptionsInput, Variant, VmKind } from "../domain/model.ts"
import { GuestExpansion, GuestExploreReport, GuestInspection } from "../domain/result.ts"
import type { CheckResult, CheckStatus, PathInspection, PrefixExpansion, ProbeResult } from "../domain/result.ts"
import type { GuestTraceEvent } from "../domain/trace.ts"
import { searchGuestSource } from "../guest/search.guest.bundle.ts"
import type { ExpandConfig, ExploreConfig, GuestOperation, InspectConfig } from "../guest/search.guest.ts"
import { findScenario, variantOf } from "../models/index.ts"
import type { ModelCompileError, VmError } from "../runtime/errors.ts"
import { ForkScriptVm, type VmSettings } from "../runtime/forkscript-vm.ts"
import type { ModelFactory } from "../runtime/model-factory.ts"
import type { SourceLocation } from "../runtime/source-location.ts"
import { TypeScriptStripper } from "../runtime/typescript-stripper.ts"
import type { CallSiteHook } from "../runtime/typescript-stripper.ts"
import { VmBudgetExceededError } from "../runtime/vm-budget-exceeded-error.ts"

export type CheckError =
  | CheckConfigError
  | ModelCompileError
  | GuestCompileError
  | GuestExecutionError
  | GuestProtocolError
  | VmBudgetExceededError
  | RustRunnerError

// Traced adversarial runs can retain thousands of Promise job lists together.
const rustObjectLimit = 4_000_000
const guestLineCount = searchGuestSource.split("\n").length

export const modelCallSites: CallSiteHook = {
  hook: "__at",
  includeSite: true,
  methods: [
    "spawn",
    "join",
    "yield",
    "waitUntil",
    "locals",
    "step",
    "choose",
    "maybe",
    "exploreAsync",
    "assert",
    "assume",
  ],
}

const compileKinds: ReadonlySet<string> = new Set(["ParseError", "UnsupportedSyntax"])

const withElapsedMs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.timed(effect), ([duration, value]) => ({
    value,
    elapsedMs: Math.round(Duration.toMillis(duration) * 10) / 10,
  }))

const decodeOptions = <Options, OptionsInput>(schema: Schema.Codec<Options, OptionsInput>, input: OptionsInput) =>
  Schema.decodeEffect(schema)(input).pipe(
    Effect.mapError((invalid) => new CheckConfigError({ message: invalid.message }))
  )

const decodePath = (input: readonly number[]) =>
  Schema.decodeEffect(BranchPath)(input).pipe(
    Effect.mapError((invalid) => new CheckConfigError({ message: `Invalid branch path: ${invalid.message}` }))
  )

const statusOf = (counterexamples: number, report: GuestExploreReport, allowVacuous: boolean): CheckStatus => {
  if (counterexamples > 0) {
    return "COUNTEREXAMPLE"
  }

  if (report.reasons.length > 0) return "TRUNCATED"
  if (!allowVacuous && report.metrics.completed === 0 && report.metrics.assumptionsPruned > 0) return "VACUOUS"
  return "PASS"
}

const programFrame = /<program>:(?<line>\d+):(?<column>\d+)/gu

const modelLocationOf = (location: SourceLocation | undefined, factory: ModelFactory, message: string) => {
  const original = (line: number, column: number) =>
    factory.originalLocation(line - guestLineCount, Math.max(0, column - 1))

  if (location !== undefined) {
    const direct = original(location.line, location.column)

    if (direct !== undefined) {
      return Option.some(direct)
    }
  }

  for (const match of message.matchAll(programFrame)) {
    const frame = original(Number(match.groups?.line), Number(match.groups?.column))

    if (frame !== undefined) {
      return Option.some(frame)
    }
  }

  return Option.fromUndefinedOr(factory.entryLocation)
}

export const mapJobLocations = (trace: readonly GuestTraceEvent[], factory: ModelFactory) =>
  trace.map((event) =>
    event.kind !== "async" || event.jobLocations === undefined
      ? event
      : {
          ...event,
          jobLocations: event.jobLocations.map((job) =>
            job === null
              ? null
              : (factory.originalLocation(job.line - guestLineCount, Math.max(0, job.column - 1)) ?? null)
          ),
        }
  )

const toGuestError = (
  failure: VmError | RustRunnerError,
  factory: ModelFactory,
  vm: "rust" | "ts",
  timeoutMs: number,
  maxLiveObjects?: number
) =>
  Match.valueTags(failure, {
    VmBudgetExceededError: ({ budget, message }) =>
      new VmBudgetExceededError({
        vm,
        budget,
        message:
          budget === "time"
            ? `timeoutMs=${timeoutMs} (raise with --timeout-ms). ${message.replace(/\.?$/u, ".")} For partial counts, set a --max-branches that finishes in time.`
            : message,
      }),
    RustRunnerError: (runnerFailure) => runnerFailure,
    VmExecutionError: ({ kind, location, message }) => {
      if (kind === "ObjectLimitExceeded") {
        return new VmBudgetExceededError({
          vm,
          budget: "objects",
          message: `ObjectLimitExceeded: maxLiveObjects=${maxLiveObjects ?? rustObjectLimit} (raise with --max-live-objects or reduce the modeled workload).`,
        })
      }
      const fields = Option.match(modelLocationOf(location, factory, message), {
        onNone: () => ({ kind, message, vm }),
        onSome: (modelLocation) => ({ kind, message, modelLocation, vm }),
      })

      return compileKinds.has(kind) ? new GuestCompileError(fields) : new GuestExecutionError(fields)
    },
  })

const diagnostics = (warnings: GuestExploreReport["warnings"], factory: ModelFactory) =>
  warnings?.length
    ? {
        warnings: warnings.map(({ kind, message, location, count }) => {
          const original =
            location && factory.originalLocation(location.line - guestLineCount, Math.max(0, location.column - 1))
          return { kind, message, ...(count ? { count } : {}), ...(original ? { location: original } : {}) }
        }),
      }
    : {}

const explorationResult = (
  report: GuestExploreReport,
  counterexamples: CheckResult["counterexamples"],
  elapsedMs: number,
  allowVacuous = false
) => ({
  ...(report.microtaskOrder
    ? { microtaskOrder: report.microtaskOrder, deterministicFifoRegions: report.deterministicFifoRegions ?? 0 }
    : {}),
  status: statusOf(counterexamples.length, report, allowVacuous),
  bounds: report.bounds ?? [],
  truncated: report.reasons.length > 0,
  reasons: report.reasons,
  metrics: { ...report.metrics, elapsedMs },
  counterexamples,
  firstPassBranchPath: report.firstPassBranchPath,
  prefixStats: buildPrefixStats(report.stats, report.statFailPaths),
  statOverflow: report.statOverflow,
  ...(report.warnings ? { warnings: report.warnings } : {}),
})

export interface SourceChecks<Source = string> {
  readonly checkSource: (source: Source, options?: CheckOptionsInput) => Effect.Effect<CheckResult, CheckError>
  readonly checkModelById: (
    id: string,
    variant: Variant,
    options?: CheckOptionsInput
  ) => Effect.Effect<CheckResult, CheckError | UnknownModelError>
  readonly replay: (
    source: Source,
    decisions: readonly number[],
    options?: ReplayOptions
  ) => Effect.Effect<CheckResult, CheckError>
  readonly inspectPath: (
    source: string,
    branchPath: readonly number[],
    options?: SliceOptionsInput
  ) => Effect.Effect<PathInspection, CheckError>
  readonly expandPrefix: (
    source: string,
    prefix: readonly number[],
    options?: SliceOptionsInput
  ) => Effect.Effect<PrefixExpansion, CheckError>
  readonly probePrefix: (
    source: string,
    prefix: readonly number[],
    options?: SliceOptionsInput
  ) => Effect.Effect<ProbeResult, CheckError>
}

type ExecuteRust = (
  program: string,
  options: VmSettings & { readonly timeout: Duration.Duration }
) => Effect.Effect<unknown, VmError | RustRunnerError>

export const sourceCheckOperations = (
  executeRust: ExecuteRust = () => Effect.fail(RustRunnerError.unavailable())
): Effect.Effect<SourceChecks<string | ModelFactory>, never, TypeScriptStripper | ForkScriptVm> =>
  Effect.gen(function* buildSourceChecks() {
    const stripper = yield* TypeScriptStripper
    const tsVm = yield* ForkScriptVm

    const runGuest = <A>(
      operation: GuestOperation,
      config: ExploreConfig | InspectConfig | ExpandConfig,
      factory: ModelFactory,
      schema: Schema.Decoder<A>,
      { vm, timeoutMs, maxLiveObjects, nowMs, seed }: VmSettings & { vm: VmKind; timeoutMs: number }
    ) => {
      const program = `${searchGuestSource}\nreturn ${operation}(${JSON.stringify(config)}, ${factory.source})`
      const settings = { timeout: Duration.millis(timeoutMs), maxLiveObjects, nowMs, seed }
      const execute = (selected: "rust" | "ts") => {
        const run =
          selected === "ts"
            ? tsVm.execute(program, settings)
            : executeRust(program, { ...settings, maxLiveObjects: maxLiveObjects ?? rustObjectLimit })
        return run.pipe(
          Effect.mapError((failure) => toGuestError(failure, factory, selected, timeoutMs, maxLiveObjects)),
          Effect.flatMap(Schema.decodeUnknownEffect(schema)),
          Effect.map((value) => ({ value, vm: selected })),
          Effect.catchTag("SchemaError", (invalid) =>
            Effect.fail(new GuestProtocolError({ operation, message: invalid.message, vm: selected }))
          ),
          Effect.withSpan(`SourceCheckEngine.guest.${operation}`, { attributes: { vm: selected } })
        )
      }
      if (vm !== "auto") return execute(vm)
      return execute("rust").pipe(
        Effect.catchTag("RustRunnerError", (error): ReturnType<typeof execute> =>
          error.reason === "MissingBinary" ||
          error.reason === "Unavailable" ||
          error.reason === "UnreadableBinary" ||
          error.reason === "SpawnFailed"
            ? execute("ts")
            : Effect.fail(error)
        )
      )
    }

    const explore = Effect.fnUntraced(function* explore(
      source: string | ModelFactory,
      options: CheckOptions,
      overrides: { readonly replayDecisions: number[] | null; readonly prefix: number[] }
    ) {
      const factory = Predicate.isString(source)
        ? yield* stripper.modelFactory(source, { callSiteHook: modelCallSites })
        : source

      const config: ExploreConfig = {
        strategy: options.strategy,
        microtaskOrder: options.microtaskOrder,
        maxBranches: options.maxBranches,
        maxDepth: options.maxDepth,
        maxCounterexamples: options.maxCounterexamples,
        findAll: options.findAll,
        recordTree: options.recordTree,
        maxTreeNodes: options.maxTreeNodes,
        maxStatNodes: options.maxStatNodes,
        ...overrides,
      }

      const { value: report, vm } = yield* runGuest("explore", config, factory, GuestExploreReport, options)

      const counterexamples = yield* pipe(
        report.counterexamples,
        Effect.forEach(({ exceptionStack, ...failure }) => {
          const annotated = annotateCounterexample(
            { ...failure, trace: mapJobLocations(failure.trace, factory) },
            "explore"
          )
          if (exceptionStack === undefined) return annotated
          const location = exceptionStack && Option.getOrUndefined(modelLocationOf(undefined, factory, exceptionStack))
          return Effect.map(annotated, (counterexample) => ({
            ...counterexample,
            exception: true as const,
            ...(location ? { modelLocation: location } : {}),
          }))
        })
      )

      const tree =
        report.tree === null
          ? undefined
          : yield* pipe(
              report.tree,
              Effect.forEach(({ trace, ...node }) =>
                trace === undefined
                  ? Effect.succeed(node)
                  : Effect.map(annotateTrace(mapJobLocations(trace, factory), "explore"), (annotated) => ({
                      ...node,
                      trace: annotated,
                    }))
              )
            )

      return { report: { ...report, ...diagnostics(report.warnings, factory) }, counterexamples, tree, vm }
    })

    const checkSource = Effect.fn("SourceCheckEngine.checkSource")(function* checkSource(
      source: string | ModelFactory,
      input: CheckOptionsInput = {}
    ) {
      const {
        elapsedMs,
        value: { counterexamples, report, tree, vm },
      } = yield* withElapsedMs(
        Effect.flatMap(decodeOptions(CheckOptions, input), (options) =>
          explore(source, options, { replayDecisions: null, prefix: [] })
        )
      )

      const result = {
        vm,
        ...explorationResult(report, counterexamples, elapsedMs, input.allowVacuous),
        actors: report.actors,
      }

      return tree === undefined
        ? result
        : ({ ...result, tree, treeOverflow: report.treeOverflow ?? false } satisfies CheckResult)
    })

    const replay = Effect.fn("SourceCheckEngine.replay")(function* replay(
      source: string | ModelFactory,
      decisions: readonly number[],
      replayOptions: ReplayOptions = {}
    ) {
      const {
        elapsedMs,
        value: { counterexamples, report, vm },
      } = yield* withElapsedMs(
        Effect.gen(function* replayDecisions() {
          const path = yield* decodePath(decisions)

          const options = yield* decodeOptions(CheckOptions, {
            ...replayOptions,
            maxBranches: 1,
            maxDepth: Math.max(path.length, 64),
          })

          return yield* explore(source, options, { replayDecisions: [...path], prefix: [] })
        })
      )

      return {
        vm,
        ...explorationResult(report, counterexamples, elapsedMs),
        actors: report.actors,
      } satisfies CheckResult
    })

    const checkModelById = Effect.fn("SourceCheckEngine.checkModelById")(function* checkModelById(
      id: string,
      variant: Variant,
      options?: CheckOptionsInput
    ) {
      const scenario = yield* Effect.fromOption(
        findScenario(id),
        () => new UnknownModelError({ id, message: `No scenario named "${id}"` })
      )

      return yield* checkSource(variantOf(scenario, variant).source, options)
    })

    const inspectPath = Effect.fn("SourceCheckEngine.inspectPath")(function* inspectPath(
      source: string,
      branchPath: readonly number[],
      input: SliceOptionsInput = {}
    ) {
      const { elapsedMs, value } = yield* withElapsedMs(
        Effect.gen(function* inspectBranch() {
          const options = yield* decodeOptions(SliceOptions, input)
          const path = yield* decodePath(branchPath)
          const factory = yield* stripper.modelFactory(source, { callSiteHook: modelCallSites })
          const config: InspectConfig = {
            microtaskOrder: options.microtaskOrder,
            maxBranches: options.maxBranches,
            branchPath: [...path],
            maxDepth: options.maxDepth,
          }
          const { value: guest } = yield* runGuest("inspectPath", config, factory, GuestInspection, options)

          return {
            branchPath: path,
            ...diagnostics(guest.warnings, factory),
            bounds: guest.bounds ?? [],
            data: yield* annotateSpine({ ...guest.data, trace: mapJobLocations(guest.data.trace, factory) }),
          }
        })
      )

      return { ...value, elapsedMs } satisfies PathInspection
    })

    const expandPrefix = Effect.fn("SourceCheckEngine.expandPrefix")(function* expandPrefix(
      source: string,
      prefix: readonly number[],
      input: SliceOptionsInput = {}
    ) {
      const { elapsedMs, value } = yield* withElapsedMs(
        Effect.gen(function* expandBelowPrefix() {
          const options = yield* decodeOptions(SliceOptions, input)
          const path = yield* decodePath(prefix)
          const factory = yield* stripper.modelFactory(source, { callSiteHook: modelCallSites })
          const config: ExpandConfig = {
            microtaskOrder: options.microtaskOrder,
            maxBranches: options.maxBranches,
            prefix: [...path],
            maxNodes: options.maxNodes,
            maxDepth: options.maxDepth,
          }

          const { value: guest } = yield* runGuest("expandPrefix", config, factory, GuestExpansion, options)

          return {
            prefix: path,
            nodes: guest.nodes,
            bounds: guest.bounds ?? [],
            ...diagnostics(guest.warnings, factory),
          }
        })
      )

      return { ...value, elapsedMs } satisfies PrefixExpansion
    })

    const probePrefix = Effect.fn("SourceCheckEngine.probePrefix")(function* probePrefix(
      source: string,
      prefix: readonly number[],
      input: SliceOptionsInput = {}
    ) {
      const {
        elapsedMs,
        value: { counterexamples, path, report },
      } = yield* withElapsedMs(
        Effect.gen(function* probeBelowPrefix() {
          const slice = yield* decodeOptions(SliceOptions, input)
          const prefixPath = yield* decodePath(prefix)

          const options = yield* decodeOptions(CheckOptions, {
            ...slice,
            strategy: "hybrid",
            maxStatNodes: 4096,
          })

          const explored = yield* explore(source, options, { replayDecisions: null, prefix: [...prefixPath] })

          return { ...explored, path: prefixPath }
        })
      )

      return { prefix: path, ...explorationResult(report, counterexamples, elapsedMs) } satisfies ProbeResult
    })

    return { checkSource, checkModelById, replay, inspectPath, expandPrefix, probePrefix }
  })

export class SourceCheckEngine extends Context.Service<SourceCheckEngine, SourceChecks>()(
  "forkcheck/SourceCheckEngine"
) {
  static readonly layer = Layer.effect(SourceCheckEngine, sourceCheckOperations())
}

export const ForkCheckBrowserLayer = SourceCheckEngine.layer.pipe(
  Layer.provide([TypeScriptStripper.layer, ForkScriptVm.layer])
)
