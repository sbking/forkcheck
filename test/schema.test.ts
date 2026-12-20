import { NodeServices } from "@effect/platform-node"
import { assert, describe, it, layer } from "@effect/vitest"
import { Array as Arr, Effect, Exit, FileSystem, Layer, Option, Order, Path, Schema } from "effect"

import { compileGuestProgram, expectedGuestBundle, guestBundleUrl, guestModuleUrl } from "../scripts/guest-bundle.ts"
import {
  annotateTrace,
  buildPrefixStats,
  compareSnapshotFields,
  decodeLocals,
  diffSnapshots,
  formatEncodedValue,
} from "../src/domain/annotate.ts"
import { ModelFileError } from "../src/domain/errors/model-file-error.ts"
import { RustRunnerError } from "../src/domain/errors/rust-runner-error.ts"
import {
  BranchBudget,
  CheckOptions,
  DecisionIndex,
  DepthLimit,
  ModelId,
  Scenario,
  SliceOptions,
} from "../src/domain/model.ts"
import { CheckMetrics, CheckResult, GuestExploreReport, StatNodes } from "../src/domain/result.ts"
import { EncodedTree, EncodedTreeJson, GuestTraceEvent, TraceEvent } from "../src/domain/trace.ts"
import { searchGuestSource } from "../src/guest/search.guest.bundle.ts"
import { scenarios } from "../src/models/index.ts"
import { ForkScriptVm } from "../src/runtime/forkscript-vm.ts"
import { TypeScriptStripper } from "../src/runtime/typescript-stripper.ts"
import { VmExecutionError } from "../src/runtime/vm-execution-error.ts"

const decisionPath = (...decisions: number[]) => decisions.map((decision) => DecisionIndex.make(decision))

describe("domain schemas", () => {
  it.effect("round-trips existing file and runner errors without adding cause fields", () =>
    Effect.gen(function* legacyErrors() {
      const codec = Schema.fromJsonString(Schema.toCodecJson(Schema.Union([ModelFileError, RustRunnerError])))
      const json = Schema.decodeEffect(Schema.fromJsonString(Schema.Json))

      for (const payload of [
        '{"_tag":"ModelFileError","path":"model.ts","message":"unreadable"}',
        '{"_tag":"RustRunnerError","reason":"MissingBinary","message":"missing"}',
      ]) {
        const decoded = yield* Schema.decodeEffect(codec)(payload)
        const encoded = yield* Schema.encodeEffect(codec)(decoded)
        assert.deepStrictEqual(yield* json(encoded), yield* json(payload))
      }
    })
  )

  it.effect("CheckOptions fills defaults and brands budgets", () =>
    Effect.gen(function* checkOptionsFillsDefaults() {
      const options = yield* Schema.decodeEffect(CheckOptions)({ maxBranches: 10 })

      const defaults: CheckOptions = {
        vm: "auto",
        strategy: "hybrid",
        allowVacuous: false,
        maxBranches: BranchBudget.make(10),
        maxDepth: DepthLimit.make(48),
        maxCounterexamples: 10,
        findAll: false,
        recordTree: false,
        maxTreeNodes: 240,
        maxStatNodes: 8192,
        timeoutMs: 60_000,
      }

      assert.deepStrictEqual(options, defaults)
      const slice = yield* Schema.decodeEffect(SliceOptions)({})
      assert.strictEqual(slice.maxNodes, 24)
    })
  )

  it("CheckOptions rejects invalid budgets and strategies", () => {
    const decode = Schema.decodeUnknownExit(CheckOptions)

    for (const bad of [
      { maxBranches: 0 },
      { maxDepth: -1 },
      { maxBranches: 1.5 },
      { strategy: "random" },
      { nowMs: 8_640_000_000_000_001 },
      { nowMs: -8_640_000_000_000_001 },
      { seed: -1 },
      { seed: Number.MAX_SAFE_INTEGER + 1 },
      { vm: "go" },
    ]) {
      assert.isTrue(Exit.isFailure(decode(bad)), JSON.stringify(bad))
    }

    assert.isTrue(Exit.isSuccess(decode({ maxDepth: 0 })))
  })

  it("branded identifiers validate their values", () => {
    assert.isTrue(Exit.isFailure(Schema.decodeExit(ModelId)("")))
    assert.isTrue(Exit.isFailure(Schema.decodeExit(DecisionIndex)(-1)))
    assert.isTrue(Exit.isSuccess(Schema.decodeExit(DecisionIndex)(3)))
  })

  it.effect("EncodedTree decodes guest snapshots and formats them", () =>
    Effect.gen(function* encodedTreeDecodesGuestSnapshots() {
      const tree = yield* Schema.decodeEffect(EncodedTreeJson)(
        JSON.stringify([
          "object",
          [
            ["items", ["array", [["number", "1"], ["hole"], ["string", "x"]]]],
            ["seen", ["set", [["bigint", "7"]]]],
            ["owners", ["map", [[["string", "a"], ["null"]]]]],
            ["clock", ["opaque", "Date"]],
            ["done", ["boolean", true]],
            ["missing", ["undefined"]],
          ],
        ])
      )

      assert.strictEqual(
        formatEncodedValue(tree),
        '{"items": [1, hole, "x"], "seen": Set{7n}, "owners": Map{"a" => null}, "clock": <Date>, "done": true, ' +
          '"missing": undefined}'
      )
      assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(EncodedTree)(["number", 1])))
      assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(EncodedTree)(["widget"])))
    })
  )

  it("diffSnapshots reports field-level changes, including removed fields", () => {
    const before: EncodedTree = [
      "object",
      [
        ["a", ["number", "1"]],
        ["b", ["string", "x"]],
        ["d", ["null"]],
      ],
    ]

    const after: EncodedTree = [
      "object",
      [
        ["a", ["number", "2"]],
        ["c", ["boolean", false]],
        ["b", ["string", "x"]],
      ],
    ]

    assert.deepStrictEqual(diffSnapshots(Option.none(), before), ['initial: {"a": 1, "b": "x", "d": null}'])
    assert.deepStrictEqual(diffSnapshots(Option.some(before), after), ["a: 1 → 2", "c: ∅ → false", "d: null → ∅"])
    assert.deepStrictEqual(diffSnapshots(Option.some(before), before), [])
    assert.deepStrictEqual(diffSnapshots(Option.some(["number", "1"]), ["number", "2"]), ["1 → 2"])
  })

  it("compareSnapshotFields classifies every field structurally", () => {
    const before: EncodedTree = [
      "object",
      [
        ["a", ["number", "1"]],
        ["b", ["string", "x"]],
        ["d", ["null"]],
      ],
    ]

    const after: EncodedTree = [
      "object",
      [
        ["a", ["number", "2"]],
        ["b", ["string", "x"]],
        ["c", ["boolean", false]],
      ],
    ]

    assert.deepStrictEqual(
      compareSnapshotFields(Option.some(before), after).map((field) => [field.key, field.change]),
      [
        ["a", "changed"],
        ["b", "unchanged"],
        ["c", "added"],
        ["d", "removed"],
      ]
    )
    const removed = compareSnapshotFields(Option.some(before), after).find((field) => field.key === "d")
    const removedValue: EncodedTree = ["null"]
    assert.deepStrictEqual(removed?.before, Option.some(removedValue))
    assert.isTrue(removed !== undefined && Option.isNone(removed.after))
    assert.deepStrictEqual(
      compareSnapshotFields(Option.none(), before).map((field) => field.change),
      ["initial", "initial", "initial"]
    )
    assert.deepStrictEqual(
      compareSnapshotFields(Option.some(["number", "1"]), ["number", "2"]).map((field) => [field.key, field.change]),
      [["value", "changed"]]
    )
  })

  it("StatNodes decodes whole six-column rows into a well-ordered rollup tree", () => {
    const decode = Schema.decodeUnknownExit(StatNodes)
    const rows = [-1, -1, 3, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1, 2, 0, 0, 0, 2, 1, 1, 0, 0, 0]
    const decoded = decode(rows)
    assert.isTrue(Exit.isSuccess(decoded))

    if (Exit.isSuccess(decoded)) {
      assert.deepStrictEqual(decoded.value[3], { parentId: 2, decision: 1, pass: 1, fail: 0, pruned: 0, trunc: 0 })
      assert.deepStrictEqual(Schema.encodeSync(StatNodes)(decoded.value), rows)
    }

    const invalid = {
      "no rows": [],
      "a missing column": [-1, -1, 3, 1, 0],
      "a non-root first row": [0, 0, 1, 0, 0, 0],
      "a negative count": [-1, -1, 1, -1, 0, 0],
      "a parent after its child": [-1, -1, 2, 0, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0],
      "a parent that is the node itself": [-1, -1, 2, 0, 0, 0, 1, 0, 1, 0, 0, 0],
      "an out-of-range parent": [-1, -1, 2, 0, 0, 0, 7, 0, 1, 0, 0, 0],
      "a repeated decision": [-1, -1, 2, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0],
      "a child counting more than its parent": [-1, -1, 1, 0, 0, 0, 0, 0, 2, 0, 0, 0],
      "a fractional count": [-1, -1, 1.5, 0, 0, 0],
    }

    for (const [problem, flat] of Object.entries(invalid)) {
      assert.isTrue(Exit.isFailure(decode(flat)), problem)
    }
  })

  it("GuestExploreReport rejects fail paths that name no failing stat node", () => {
    const report = {
      reasons: [],
      actors: [],
      metrics: {
        branches: 1,
        completed: 0,
        assumptionsPruned: 0,
        scheduleForks: 0,
        choiceForks: 0,
        maxDepthReached: 1,
      },
      counterexamples: [],
      firstPassBranchPath: null,
      stats: [-1, -1, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0],
      statFailPaths: { "0": [1], "1": [1] },
      statOverflow: false,
      tree: null,
    }

    const decode = Schema.decodeUnknownExit(GuestExploreReport)
    assert.isTrue(Exit.isSuccess(decode(report)))

    for (const statFailPaths of [{ "2": [1] }, { "01": [1] }, { x: [1] }, { "1": [] }]) {
      assert.isTrue(Exit.isFailure(decode({ ...report, statFailPaths })), JSON.stringify(statFailPaths))
    }

    const noFailures = { ...report, stats: [-1, -1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0] }
    assert.isTrue(Exit.isFailure(decode(noFailures)))
  })

  it("buildPrefixStats keys rollups by branch path", () => {
    const stats = Schema.decodeSync(StatNodes)([
      -1, -1, 3, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1, 2, 0, 0, 0, 2, 1, 1, 0, 0, 0,
    ])

    const prefixStats = buildPrefixStats(stats, { "0": decisionPath(0, 1), "2": decisionPath(1) })
    assert.deepStrictEqual(Arr.sort(Object.keys(prefixStats), Order.String), ["", "0", "1", "1,1"])
    assert.deepStrictEqual(prefixStats[""], { pass: 3, fail: 1, pruned: 0, trunc: 0, failPath: decisionPath(0, 1) })
    assert.deepStrictEqual(prefixStats["1,1"]?.pass, 1)
    assert.deepStrictEqual(prefixStats["1"]?.failPath, decisionPath(1))
  })

  it("trace events decode by kind", () => {
    const decode = Schema.decodeUnknownExit(TraceEvent)
    assert.isTrue(Exit.isSuccess(decode({ kind: "choice", label: "l", index: 1, value: "true", optionsCount: 2 })))
    assert.isTrue(Exit.isFailure(decode({ kind: "choice", label: "l", index: -1, value: "true", optionsCount: 2 })))
    assert.isTrue(Exit.isFailure(decode({ kind: "teleport" })))
  })

  it.effect("trace events carry a 1-based line and actor frames whose locals decode by name", () =>
    Effect.gen(function* traceEventsCarryLinesAndFrames() {
      const frame = {
        actorId: 0,
        actor: "reader",
        line: 12,
        status: "yielded",
        locals: `["object",[["loaded",["number","1"]]]]`,
      }

      const { locals: _locals, ...bare } = frame
      const { actorId: _actorId, ...noId } = bare

      const guest = {
        kind: "step",
        actor: "writer",
        event: "e",
        fromYield: true,
        line: 14,
        frames: [frame, { ...bare, actorId: 1, actor: "w" }],
      }

      const decodeGuest = Schema.decodeUnknownExit(GuestTraceEvent)
      const event = yield* Schema.decodeUnknownEffect(GuestTraceEvent)(guest)

      const bads = [
        { line: 0 },
        { fromYield: "yes" },
        { frames: [{ ...frame, status: "sleeping" }] },
        { frames: [{ ...frame, line: -1 }] },
        { frames: [{ ...frame, actorId: -1 }] },
        { frames: [noId] },
      ]

      for (const bad of bads) {
        assert.isTrue(Exit.isFailure(decodeGuest({ ...guest, ...bad })), JSON.stringify(bad))
      }

      const [annotated] = yield* annotateTrace([event], "test")
      assert.isDefined(annotated)
      const encoded = yield* Schema.encodeEffect(TraceEvent)(annotated)
      assert.deepStrictEqual(encoded.frames, [
        {
          actorId: 0,
          actor: "reader",
          line: 12,
          status: "yielded",
          locals: [{ name: "loaded", value: "1", tree: ["number", "1"] }],
        },
        { actorId: 1, actor: "w", line: 12, status: "yielded" },
      ])
      assert.isTrue(annotated.kind === "step" && annotated.fromYield === true)
      assert.isTrue(Exit.isSuccess(Schema.decodeExit(TraceEvent)(annotated)))
      assert.deepStrictEqual(decodeLocals(["number", "7"]), [{ name: "value", value: "7", tree: ["number", "7"] }])
    })
  )

  it("CheckMetrics VM counters default to 0 when a report omits them", () => {
    const metrics = Schema.decodeSync(CheckMetrics)({
      branches: 1,
      completed: 1,
      assumptionsPruned: 0,
      scheduleForks: 0,
      choiceForks: 0,
      maxDepthReached: 0,
      elapsedMs: 0,
    })

    assert.deepStrictEqual(
      [metrics.continuationsCaptured, metrics.continuationsResumed, metrics.worldsForked],
      [0, 0, 0]
    )
    const counted = Schema.decodeSync(CheckMetrics)({ ...metrics, continuationsCaptured: 5, worldsForked: 2 })
    assert.deepStrictEqual(
      [counted.continuationsCaptured, counted.continuationsResumed, counted.worldsForked],
      [5, 0, 2]
    )
    assert.isTrue(Exit.isFailure(Schema.decodeExit(CheckMetrics)({ ...metrics, worldsForked: -1 })))
  })

  it("CheckResult round-trips through JSON", () => {
    const result = Schema.decodeSync(CheckResult)({
      status: "PASS",
      vm: "ts",
      truncated: false,
      reasons: [],
      actors: ["a"],
      metrics: {
        branches: 1,
        completed: 1,
        assumptionsPruned: 0,
        scheduleForks: 0,
        choiceForks: 0,
        maxDepthReached: 0,
        elapsedMs: 0.4,
      },
      counterexamples: [],
      firstPassBranchPath: [],
      prefixStats: { "": { pass: 1, fail: 0, pruned: 0, trunc: 0, failPath: null } },
      statOverflow: false,
    })

    const CheckResultJson = Schema.fromJsonString(CheckResult)
    const json = Schema.encodeSync(CheckResultJson)(result)
    assert.deepStrictEqual(Schema.decodeSync(CheckResultJson)(json), result)
  })
})

describe("scenario catalog", () => {
  it("has all eight scenarios with valid sources and diffs", () => {
    assert.deepStrictEqual(
      scenarios.map((s) => s.meta.id),
      [
        "fencing-lock",
        "token-refresh",
        "optimistic-ui",
        "cache-stampede",
        "webhook-saga",
        "outbox-relay",
        "child-cancel",
        "bank-transfer",
      ]
    )

    for (const scenario of scenarios) {
      assert.deepStrictEqual(Schema.decodeSync(Scenario)(scenario), scenario)
      assert.include(scenario.buggy.source, 'import type { CheckAPI } from "forkcheck"')
      assert.include(scenario.fixed.source, 'import type { CheckAPI } from "forkcheck"')
      assert.notInclude(scenario.buggy.source, "effscript")
      assert.notInclude(scenario.fixed.source, "effscript")
      assert.notStrictEqual(scenario.buggy.source, scenario.fixed.source)
      assert.include(scenario.diff.unified, `--- models/${scenario.meta.id}.ts`)
      assert.isAbove(scenario.diff.buggyLines.length + scenario.diff.fixedLines.length, 0)
      const fixedLines = scenario.fixed.source.split("\n")

      for (const line of scenario.diff.fixedLines) {
        assert.isDefined(fixedLines[line - 1])
      }
    }
  })
})

describe("EncodedTree properties", () => {
  it.prop(
    "round-trips through its JSON codec",
    { tree: EncodedTree },
    ({ tree }) => {
      const json = Schema.encodeSync(EncodedTreeJson)(tree)
      assert.deepStrictEqual(Schema.decodeSync(EncodedTreeJson)(json), tree)
      assert.strictEqual(Schema.encodeSync(EncodedTreeJson)(Schema.decodeSync(EncodedTreeJson)(json)), json)
    },
    { arbitrary: { runs: 300 } }
  )

  it.prop(
    "formats stably across a codec round trip",
    { tree: EncodedTree },
    ({ tree }) => {
      const roundTripped = Schema.decodeSync(EncodedTreeJson)(Schema.encodeSync(EncodedTreeJson)(tree))
      assert.strictEqual(formatEncodedValue(roundTripped), formatEncodedValue(tree))
      assert.deepStrictEqual(diffSnapshots(Option.none(), tree), [`initial: ${formatEncodedValue(tree)}`])
    },
    { arbitrary: { runs: 300 } }
  )

  it.prop(
    "diffs to nothing against itself",
    { tree: EncodedTree },
    ({ tree }) => {
      const copy = Schema.decodeSync(EncodedTreeJson)(Schema.encodeSync(EncodedTreeJson)(tree))
      assert.deepStrictEqual(diffSnapshots(Option.some(tree), copy), [])
      assert.isTrue(compareSnapshotFields(Option.some(tree), copy).every((field) => field.change === "unchanged"))
    },
    { arbitrary: { runs: 300 } }
  )
})

const GuestBuild = Layer.mergeAll(NodeServices.layer, TypeScriptStripper.layer, ForkScriptVm.layer)

describe("guest engine source", () => {
  it("is self-contained JavaScript", () => {
    assert.notMatch(searchGuestSource, /^\s*(?:import|export)\b/mu)
    assert.notInclude(searchGuestSource, "__vi")
    assert.notInclude(searchGuestSource, "__name(")
    assert.notMatch(searchGuestSource, /:\s*(?:Array<|ReadonlyArray<|Session\b|ForkRequest\b)/u)

    for (const fn of ["function explore(", "function inspectPath(", "function expandPrefix(", "function runModel("]) {
      assert.include(searchGuestSource, fn)
    }
  })

  layer(GuestBuild)((guestIt) => {
    guestIt.effect("is the checked-in compile of src/guest/search/*.ts and src/guest/models/*.ts", () =>
      Effect.gen(function* bundleIsCheckedInCompile() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const compiled = yield* compileGuestProgram()
        const expected = yield* expectedGuestBundle
        assert.strictEqual(searchGuestSource, compiled.js, "run `pnpm run build:guest`")
        assert.strictEqual(yield* fs.readFileString(yield* path.fromFileUrl(guestBundleUrl)), expected)

        let totalLines = 0

        for (const module of compiled.modules) {
          const source = yield* fs.readFileString(yield* path.fromFileUrl(guestModuleUrl(module.name)))
          assert.strictEqual(module.lineCount, source.split("\n").length, module.name)
          totalLines += module.lineCount
        }

        assert.strictEqual(compiled.js.split("\n").length, totalLines)
      })
    )

    guestIt.effect("reports engine locations as exact lines within their search module", () =>
      Effect.gen(function* reportsEngineLocationsAsGuestLines() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const vm = yield* ForkScriptVm
        const compiled = yield* compileGuestProgram()
        const inspectModule = compiled.modules.find((module) => module.name === "inspect")
        assert.isDefined(inspectModule)
        const sourceLines = (yield* fs.readFileString(yield* path.fromFileUrl(guestModuleUrl("inspect")))).split("\n")
        const model = "function() { return function(check) { check.maybe('x') } }"

        const error = yield* Effect.flip(
          Effect.asVoid(vm.execute(`${searchGuestSource}\nreturn inspectPath(null, ${model})`))
        )

        assert.instanceOf(error, VmExecutionError)
        assert.include(error.message, "TypeError")
        assert.isDefined(error.location)
        const moduleLine = error.location.line - inspectModule.startLine + 1
        assert.include(sourceLines[moduleLine - 1], "config.maxBranches")
      })
    )

    guestIt.effect("compiles in the VM and defines every operation", () =>
      Effect.gen(function* compilesAndDefinesEveryOperation() {
        const vm = yield* ForkScriptVm

        const kinds = yield* vm.execute(
          `${searchGuestSource}\nreturn [typeof explore, typeof inspectPath, typeof expandPrefix]`
        )

        assert.deepStrictEqual(kinds, ["function", "function", "function"])
      })
    )
  })
})
