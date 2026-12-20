import { assert, it, layer } from "@effect/vitest"
import { Effect, FileSystem, Option, Path, Schema } from "effect"

import { GuestExecutionError } from "../src/domain/errors/guest-execution-error.ts"
import { ModelFileError } from "../src/domain/errors/model-file-error.ts"
import type { Scenario } from "../src/domain/model.ts"
import type { Counterexample, PrefixStats } from "../src/domain/trace.ts"
import { scenarios } from "../src/models/index.ts"
import { ForkCheckNodeLayer } from "../src/node.ts"
import { ForkCheckEngine } from "../src/services/fork-check-engine.ts"

const numbers = (xs: readonly number[]): number[] => xs.map(Number)

const model = (body: string) => `export default function model(m) {\n${body}\n}\n`

const firstCounterexample = (result: {
  readonly status: string
  readonly counterexamples: readonly Counterexample[]
}): Counterexample => {
  const [failure] = result.counterexamples
  assert.isDefined(failure, `expected a counterexample, got ${result.status}`)

  return failure
}

const rootStatOf = (result: { readonly prefixStats: PrefixStats }) => {
  const root = result.prefixStats[""]
  assert.isDefined(root, "every search rolls its outcomes up into the root prefix")

  return root
}

const scenarioById = (id: string): Scenario => {
  const found = scenarios.find((scenario) => scenario.meta.id === id)
  assert.isDefined(found, `no scenario named ${id}`)

  return found
}

const blockedWaiterModel = (join: string) =>
  model(`
          let ready = false
          m.spawn('waiter', () => { m.waitUntil(() => ready); m.step('released') })
          m.spawn('idle', () => { m.waitUntil(() => ready) }, { daemon: true })
          ${join}
          m.step('main', 'after join')
        `)

layer(ForkCheckNodeLayer)("ForkCheckEngine", (engineIt) => {
  engineIt.effect("BFS finds the shortest counterexample while DFS follows its first branch", () =>
    Effect.gen(function* bfsFindsShortestCounterexampleDFS() {
      const engine = yield* ForkCheckEngine

      const source = model(`
        if (!m.maybe('fastBug')) {
          m.maybe('detour1')
          m.maybe('detour2')
        }
        m.assert(false, 'boom')
      `)

      const bfs = yield* engine.checkSource(source, { strategy: "bfs" })
      const dfs = yield* engine.checkSource(source, { strategy: "dfs" })
      assert.strictEqual(firstCounterexample(bfs).depth, 1)
      assert.strictEqual(firstCounterexample(dfs).depth, 3)
    })
  )

  engineIt.effect("mutable heap, Maps, Sets, and actor stacks stay isolated per branch", () =>
    Effect.gen(function* mutableHeapMapsSetsActor() {
      const engine = yield* ForkCheckEngine

      const source = model(`
        const seen = new Set<string>()
        const log: string[] = []
        const byActor = new Map<string, number>()
        for (const id of ['A', 'B']) {
          m.spawn(id, () => {
            const local = id + ':' + m.choose('pick', ['x', 'y'])
            m.yield(local)
            seen.add(local)
            log.push(local)
            byActor.set(id, (byActor.get(id) ?? 0) + 1)
          })
        }
        m.join()
        m.assert(seen.size === 2 && log.length === 2 && byActor.get('A') === 1, 'branch contamination')
      `)

      for (const strategy of ["bfs", "dfs"] as const) {
        const result = yield* engine.checkSource(source, { strategy })
        assert.strictEqual(result.status, "PASS")
        assert.isAbove(result.metrics.completed, 4)
      }
    })
  )

  engineIt.effect("branch and depth budgets report truncation, never PASS", () =>
    Effect.gen(function* branchDepthBudgetsReportTruncation() {
      const engine = yield* ForkCheckEngine
      const source = model(`m.maybe('a'); m.maybe('b'); m.maybe('c')`)
      const branchCut = yield* engine.checkSource(source, { maxBranches: 2 })
      assert.strictEqual(branchCut.status, "TRUNCATED")
      assert.deepStrictEqual(branchCut.reasons, ["maxBranches"])
      assert.isAbove(rootStatOf(branchCut).trunc, 0)
      const depthCut = yield* engine.checkSource(source, { maxDepth: 1 })
      assert.strictEqual(depthCut.status, "TRUNCATED")
      assert.deepStrictEqual(depthCut.reasons, ["maxDepth"])
    })
  )

  engineIt.effect("assume(false) prunes without counting a failure", () =>
    Effect.gen(function* assumeFalsePrunesWithoutCounting() {
      const engine = yield* ForkCheckEngine

      const result = yield* engine.checkSource(
        model(`
        const n = m.choose('n', [0, 1, 2])
        m.assume(n !== 2)
        m.assert(n < 2, 'unreachable')
      `)
      )

      assert.strictEqual(result.status, "PASS")
      assert.strictEqual(result.metrics.assumptionsPruned, 1)
      assert.strictEqual(result.metrics.completed, 2)
      assert.deepStrictEqual(result.prefixStats[""], { pass: 2, fail: 0, pruned: 1, trunc: 0, failPath: null })
      assert.deepStrictEqual(result.prefixStats["2"], { pass: 0, fail: 0, pruned: 1, trunc: 0, failPath: null })
    })
  )

  engineIt.effect("findAll collects counterexamples up to maxCounterexamples", () =>
    Effect.gen(function* findAllCollectsUpToCap() {
      const engine = yield* ForkCheckEngine

      const result = yield* engine.checkSource(
        model(`const route = m.choose('route', [0, 1, 2]); m.assert(false, 'failed on ' + route)`),
        { findAll: true, maxCounterexamples: 2 }
      )

      assert.deepStrictEqual(
        result.counterexamples.map((c) => numbers(c.decisions)),
        [[0], [1]]
      )
      assert.deepStrictEqual(result.reasons, ["maxCounterexamples"])
      assert.deepStrictEqual(numbers(result.prefixStats["1"]?.failPath ?? []), [1])
    })
  )

  engineIt.effect("exploreAsync tells an exact fit from real truncation", () =>
    Effect.gen(function* exploreAsyncTellsExactFitFromTruncation() {
      const engine = yield* ForkCheckEngine
      const exact = yield* engine.checkSource(model(`m.exploreAsync(async () => 1, () => null, { maxBranches: 1 })`))
      assert.strictEqual(exact.status, "PASS")

      const cut = yield* engine.checkSource(
        model(`
        m.exploreAsync(async () => {
          async function work() { await Promise.resolve() }
          await Promise.all([work(), work()])
        }, () => null, { maxBranches: 1, microtaskOrder: "adversarial" })
      `)
      )

      assert.deepStrictEqual(cut.reasons, ["maxAsyncBranches"])
    })
  )

  engineIt.effect(
    "export default keeps the value it exported, so reassigning the binding later can't hide a failure",
    () =>
      Effect.gen(function* exportDefaultKeepsValueExported() {
        const engine = yield* ForkCheckEngine

        const result = yield* engine.checkSource(
          "let run = m => m.assert(false, 'broken'); export default run; run = () => {}"
        )

        assert.strictEqual(result.status, "COUNTEREXAMPLE")
        assert.strictEqual(firstCounterexample(result).message, "broken")
      })
  )

  engineIt.effect("recordTree captures decision nodes, outcomes, and traces", () =>
    Effect.gen(function* recordTreeCapturesDecisionNodes() {
      const engine = yield* ForkCheckEngine
      const result = yield* engine.checkModelById("fencing-lock", "buggy", { recordTree: true })
      assert.strictEqual(result.status, "COUNTEREXAMPLE")
      assert.isAbove(result.tree?.length ?? 0, 2)
      assert.isTrue(result.tree?.some((node) => node.kind === "fail" && node.trace !== undefined))
      assert.strictEqual(result.tree?.[0]?.kind, "root")
    })
  )

  engineIt.effect("invalid replays and uncaught model errors fail with typed errors", () =>
    Effect.gen(function* invalidReplaysUncaughtModelErrors() {
      const engine = yield* ForkCheckEngine
      const source = model(`m.assert(!m.maybe('fail'), 'boom')`)

      for (const bad of [[], [0], [2], [1, 0]]) {
        const error = yield* Effect.flip(engine.replay(source, bad))
        assert.strictEqual(error._tag, "GuestExecutionError", JSON.stringify(bad))
      }

      const negative = yield* Effect.flip(engine.replay(source, [-1]))
      assert.strictEqual(negative._tag, "CheckConfigError")

      const thrown = yield* Effect.flip(engine.checkSource(model(`throw new Error('uncaught')`)))
      assert.strictEqual(thrown._tag, "GuestExecutionError")
      assert.include(thrown.message, "uncaught")

      const crash = yield* Effect.flip(
        engine.checkSource(`export default function model(m) {\n  const state = null\n  return state.missing\n}`)
      )

      assert.instanceOf(crash, GuestExecutionError)
      assert.include(crash.message, "TypeError")
      assert.strictEqual(crash.modelLocation?.line, 3)
    })
  )

  engineIt.effect("rejects bad options and models before running them", () =>
    Effect.gen(function* rejectsBadOptionsModelsBefore() {
      const engine = yield* ForkCheckEngine
      const options = yield* Effect.flip(engine.checkSource(model(""), { maxBranches: 0 }))
      assert.strictEqual(options._tag, "CheckConfigError")
      const syntax = yield* Effect.flip(engine.checkSource("export default function model(m) {"))
      assert.strictEqual(syntax._tag, "ModelSyntaxError")

      const runtimeImport = yield* Effect.flip(
        engine.checkSource(`import fs from 'node:fs'\nexport default function model(m) { m.step(fs.name) }`)
      )

      assert.strictEqual(runtimeImport._tag, "UnsupportedImportError")
      const missing = yield* Effect.flip(engine.checkSource("const model = () => {}"))
      assert.strictEqual(missing._tag, "MissingModelExportError")
      const notSync = yield* Effect.flip(engine.checkSource("export default async function model(m) {}"))
      assert.strictEqual(notSync._tag, "GuestExecutionError")
    })
  )

  engineIt.effect("a model that never ends exceeds the time budget", () =>
    Effect.gen(function* modelNeverEndsExceedsTime() {
      const engine = yield* ForkCheckEngine
      const error = yield* Effect.flip(engine.checkSource(model("while (true) {}"), { timeoutMs: 100 }))
      assert.strictEqual(error._tag, "VmBudgetExceededError")
    })
  )

  engineIt.effect("checkModelById and checkFile resolve their sources", () =>
    Effect.gen(function* checkModelByIdAndCheckFileResolveSources() {
      const engine = yield* ForkCheckEngine
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const unknown = yield* Effect.flip(engine.checkModelById("no-such-model", "buggy"))
      assert.strictEqual(unknown._tag, "UnknownModelError")
      const missingFile = yield* Effect.flip(engine.checkFile("/definitely/not/a/model.ts"))
      assert.instanceOf(missingFile, ModelFileError)
      assert.nestedPropertyVal(missingFile, "cause.reason._tag", "NotFound")
      assert.nestedPropertyVal(missingFile, "cause.cause.code", "ENOENT")
      const codec = Schema.toCodecJson(ModelFileError)
      const encoded = yield* Schema.encodeEffect(codec)(missingFile)
      const decoded = yield* Schema.decodeEffect(codec)(encoded)
      assert.instanceOf(decoded.cause, Error)
      assert.strictEqual(decoded.cause.message, missingFile.message)

      const dir = yield* fs.makeTempDirectoryScoped()
      const file = path.join(dir, "model.ts")
      yield* fs.writeFileString(file, model(`m.assert(m.choose('n', [1, 2, 3]) < 3, 'too big')`))
      const result = yield* engine.checkFile(file)
      assert.strictEqual(result.status, "COUNTEREXAMPLE")
      assert.deepStrictEqual(numbers(firstCounterexample(result).branchPath), [2])
    }).pipe(Effect.scoped)
  )

  engineIt.effect("inspectPath replays a counterexample's spine with every fork's options", () =>
    Effect.gen(function* inspectPathReplaysSpine() {
      const engine = yield* ForkCheckEngine
      const { source } = scenarioById("fencing-lock").buggy
      const failure = firstCounterexample(yield* engine.checkSource(source))
      const inspection = yield* engine.inspectPath(source, failure.branchPath)
      const { data } = inspection
      assert.strictEqual(data.terminal.kind, "fail")
      assert.strictEqual(data.terminal.message, failure.message)
      assert.deepStrictEqual(data.terminal.branchPath, failure.branchPath)
      assert.deepStrictEqual(data.trace, failure.trace)
      assert.strictEqual(data.spine.length, failure.branchPath.length)

      for (const [depth, fork] of data.spine.entries()) {
        assert.strictEqual(fork.depth, depth)
        assert.strictEqual(fork.chosenIndex, failure.branchPath[depth])
        assert.deepStrictEqual(fork.prefixAfter, failure.branchPath.slice(0, depth + 1))
        assert.isAtLeast(fork.options.length, 2)
        assert.isTrue(fork.options.every((option, index) => option.index === index))
        assert.isTrue(fork.stepsBefore.every((step) => step.kind === "step"))
      }

      assert.include(data.actors.map(String), "writerA")
      assert.isDefined(data.spine[0]?.snapshotBefore)
      assert.isDefined(data.terminal.snapshot)
    })
  )

  engineIt.effect("inspectPath takes the first option where the path runs out", () =>
    Effect.gen(function* inspectPathTakesFirstOption() {
      const engine = yield* ForkCheckEngine

      const source = model(`
        const a = m.choose('a', ['x', 'y'])
        const b = m.maybe('b')
        m.step('result', a + ':' + b)
        m.assume(!(a === 'y' && b))
      `)

      const empty = yield* engine.inspectPath(source, [])
      assert.deepStrictEqual(
        empty.data.spine.map((f) => f.chosenIndex),
        [0, 0]
      )
      assert.strictEqual(empty.data.terminal.kind, "pass")
      assert.strictEqual(empty.data.terminal.stepsBefore[0]?.event, "x:false")
      assert.deepStrictEqual(
        empty.data.spine[1]?.options.map((o) => [o.label, o.isTrue, o.isFalse]),
        [
          ["false", false, true],
          ["true", true, false],
        ]
      )
      const pruned = yield* engine.inspectPath(source, [1, 1])
      assert.strictEqual(pruned.data.terminal.kind, "pruned")
      const unavailable = yield* Effect.flip(engine.inspectPath(source, [9]))
      assert.include(unavailable.message, "Unavailable choice index 9")
      const shallow = yield* engine.inspectPath(source, [], { maxDepth: 1 })
      assert.strictEqual(shallow.data.terminal.kind, "truncated")
    })
  )

  engineIt.effect("expandPrefix lists a prefix's children breadth first within its budget", () =>
    Effect.gen(function* expandPrefixListsChildren() {
      const engine = yield* ForkCheckEngine

      const source = model(`
        const a = m.choose('a', [1, 2, 3])
        if (a === 3) m.assert(false, 'three')
        m.maybe('b')
      `)

      const root = yield* engine.expandPrefix(source, [], { maxNodes: 100 })
      const byKey = new Map(root.nodes.map((node) => [node.key, node]))
      assert.strictEqual(byKey.get("")?.kind, "choice")
      assert.strictEqual(byKey.get("")?.childrenCount, 3)
      assert.strictEqual(byKey.get("0")?.edgeLabel, "1")
      assert.strictEqual(byKey.get("0")?.kind, "choice")
      assert.strictEqual(byKey.get("2")?.kind, "fail")
      assert.strictEqual(byKey.get("2")?.message, "three")
      assert.strictEqual(byKey.get("1,1")?.kind, "pass")
      assert.isTrue(byKey.get("1,1")?.isTrue)
      assert.strictEqual(root.nodes.length, 1 + 3 + 4)

      const child = yield* engine.expandPrefix(source, [1])
      assert.strictEqual(child.nodes[0]?.key, "1")
      assert.deepStrictEqual(
        child.nodes.map((n) => n.key),
        ["1", "1,0", "1,1"]
      )

      const tight = yield* engine.expandPrefix(source, [], { maxNodes: 2 })
      assert.isTrue(tight.nodes.some((n) => n.key === "0" && !n.expanded))
    })
  )

  engineIt.effect("probePrefix searches the subtree under a prefix", () =>
    Effect.gen(function* probePrefixSearchesSubtree() {
      const engine = yield* ForkCheckEngine
      const { source } = scenarioById("fencing-lock").buggy
      const failure = firstCounterexample(yield* engine.checkSource(source))
      const prefix = failure.branchPath.slice(0, 1)
      const probe = yield* engine.probePrefix(source, prefix)
      assert.strictEqual(probe.status, "COUNTEREXAMPLE")
      assert.deepStrictEqual(firstCounterexample(probe).branchPath.slice(0, 1), prefix)
      assert.isDefined(probe.prefixStats[prefix.join(",")])

      for (const key of Object.keys(probe.prefixStats)) {
        assert.isTrue(key === "" || key.startsWith(String(prefix[0])), key)
      }
    })
  )

  engineIt.effect(
    "an async region followed by a choice has one depth across check, replay, inspect, expand, and probe",
    () =>
      Effect.gen(function* asyncRegionFollowedChoiceHas() {
        const engine = yield* ForkCheckEngine

        const source = model(`
        m.exploreAsync(async () => {
          async function work() { await Promise.resolve() }
          await Promise.all([work(), work()])
          return 1
        }, () => null)
        m.assert(!m.maybe('fault'), 'fault injected')
      `)

        const deep = { maxDepth: 2 }
        const check = yield* engine.checkSource(source, deep)
        assert.strictEqual(check.status, "COUNTEREXAMPLE")
        assert.deepStrictEqual(check.reasons, [])
        assert.strictEqual(check.metrics.maxDepthReached, 2)
        const failure = firstCounterexample(check)
        assert.strictEqual(failure.branchPath.length, 2)
        assert.strictEqual(failure.depth, 2)
        assert.isAbove(failure.decisions.length, failure.branchPath.length)

        const replayed = yield* engine.replay(source, failure.decisions)
        assert.deepStrictEqual(replayed.counterexamples, [failure])

        const inspected = yield* engine.inspectPath(source, failure.branchPath, deep)
        assert.strictEqual(inspected.data.terminal.kind, "fail")
        assert.deepStrictEqual(
          inspected.data.spine.map((fork) => fork.kind),
          ["async", "choice"]
        )
        assert.deepStrictEqual(inspected.data.terminal.decisions, failure.decisions)

        const expanded = yield* engine.expandPrefix(source, [], { ...deep, maxNodes: 200 })
        const leaf = expanded.nodes.find((node) => node.key === failure.branchPath.join(","))
        assert.strictEqual(leaf?.kind, "fail")
        assert.isFalse(expanded.nodes.some((node) => node.kind === "truncated"))

        const probe = yield* engine.probePrefix(source, [], deep)
        assert.strictEqual(probe.status, "COUNTEREXAMPLE")

        const shallow = { maxDepth: 1 }
        const cut = yield* engine.checkSource(source, shallow)
        assert.strictEqual(cut.status, "TRUNCATED")
        assert.deepStrictEqual(cut.reasons, ["maxDepth"])
        assert.strictEqual(cut.metrics.maxDepthReached, 1)
        const cutInspection = yield* engine.inspectPath(source, failure.branchPath, shallow)
        assert.strictEqual(cutInspection.data.terminal.kind, "truncated")
        assert.strictEqual(cutInspection.data.spine.length, 1)
        const cutExpansion = yield* engine.expandPrefix(source, [], { ...shallow, maxNodes: 200 })
        assert.isTrue(cutExpansion.nodes.some((node) => node.kind === "truncated" && node.depth === 1))
        assert.isFalse(cutExpansion.nodes.some((node) => node.kind === "fail"))
        const cutProbe = yield* engine.probePrefix(source, [], shallow)
        assert.strictEqual(cutProbe.status, "TRUNCATED")
      })
  )

  engineIt.effect("a prefix longer than maxDepth is cut at the limit by inspect, expand, and probe alike", () =>
    Effect.gen(function* prefixLongerMaxDepthCutLimit() {
      const engine = yield* ForkCheckEngine

      const source = model(`
        const a = m.maybe('a')
        const b = m.maybe('b')
        const c = m.maybe('c')
        m.assert(!(a && b && c), 'all three')
      `)

      const prefix = [1, 1, 1]
      const shallow = { maxDepth: 2 }

      const inspected = yield* engine.inspectPath(source, prefix, shallow)
      assert.strictEqual(inspected.data.terminal.kind, "truncated")
      assert.deepStrictEqual(numbers(inspected.data.terminal.branchPath), [1, 1])
      assert.strictEqual(inspected.data.spine.length, 2)

      const expanded = yield* engine.expandPrefix(source, prefix, { ...shallow, maxNodes: 200 })
      assert.deepStrictEqual(
        expanded.nodes.map((node) => [node.key, node.kind]),
        [["1,1", "truncated"]]
      )
      assert.isFalse(expanded.nodes.some((node) => node.depth > 2 || node.kind === "fail"))

      const probe = yield* engine.probePrefix(source, prefix, shallow)
      assert.strictEqual(probe.status, "TRUNCATED")
      assert.deepStrictEqual(probe.reasons, ["maxDepth"])
      assert.deepStrictEqual(probe.counterexamples, [])
      assert.strictEqual(probe.metrics.maxDepthReached, 2)

      const deep = { maxDepth: 3 }
      assert.strictEqual((yield* engine.inspectPath(source, prefix, deep)).data.terminal.kind, "fail")
      const deepExpansion = yield* engine.expandPrefix(source, prefix, { ...deep, maxNodes: 200 })
      assert.deepStrictEqual(
        deepExpansion.nodes.map((node) => [node.key, node.kind]),
        [["1,1,1", "fail"]]
      )
      assert.strictEqual((yield* engine.probePrefix(source, prefix, deep)).status, "COUNTEREXAMPLE")
    })
  )

  engineIt.effect("join() fails a branch whose ordinary actors are blocked forever", () =>
    Effect.gen(function* joinFailsBranchWhoseOrdinary() {
      const engine = yield* ForkCheckEngine

      for (const join of ["m.join()", "/* implicit join when the model returns */"]) {
        const result = yield* engine.checkSource(blockedWaiterModel(join))
        assert.strictEqual(result.status, "COUNTEREXAMPLE", join)
        const failure = firstCounterexample(result)
        assert.include(failure.message, "Deadlock")
        assert.include(failure.message, "waiter")
        assert.notInclude(failure.message, "idle")
        assert.strictEqual(result.metrics.completed, 0)
        const afterJoin = failure.trace.some((event) => event.kind === "step" && event.event === "after join")
        assert.strictEqual(afterJoin, join !== "m.join()")
        const inspection = yield* engine.inspectPath(blockedWaiterModel(join), failure.branchPath)
        assert.strictEqual(inspection.data.terminal.kind, "fail")
        assert.strictEqual(inspection.data.terminal.message, failure.message)
      }
    })
  )

  engineIt.effect("join() returns at quiescence with idle daemons parked, and a later join() wakes them", () =>
    Effect.gen(function* joinReturnsQuiescenceIdleDaemons() {
      const engine = yield* ForkCheckEngine

      const source = model(`
        const queue: string[] = []
        let processed = 0
        for (const id of ['c1', 'c2']) {
          m.spawn(id, () => {
            while (true) {
              m.waitUntil(() => queue.length > 0)
              m.step('takes ' + queue.shift())
              processed++
              m.yield()
            }
          }, { daemon: true })
        }
        queue.push('first')
        m.join()
        m.assert(processed === 1, 'one consumer takes the first message; the other stays idle')
        queue.push('second')
        m.join()
        m.assert(processed === 2, 'a parked consumer wakes for the second message')
      `)

      const result = yield* engine.checkSource(source)
      assert.strictEqual(result.status, "PASS")
      assert.isAbove(result.metrics.completed, 1)
      assert.isFalse(result.truncated)

      const outbox = scenarioById("outbox-relay")
      const fixed = yield* engine.checkSource(outbox.fixed.source)
      assert.strictEqual(fixed.status, "PASS")
      const bad = yield* engine.checkSource(outbox.fixed.source.replaceAll("{ daemon: true }", "{ daemon: false }"))
      assert.strictEqual(bad.status, "COUNTEREXAMPLE")
      assert.include(firstCounterexample(bad).message, "Deadlock")
    })
  )

  for (const scenario of scenarios) {
    engineIt.effect(
      `${scenario.meta.id}: buggy fails with a shortest trace that replays; fixed passes exhaustively`,
      () =>
        Effect.gen(function* buggyFailsShortestTraceReplays() {
          const engine = yield* ForkCheckEngine
          const buggy = yield* engine.checkSource(scenario.buggy.source)
          assert.strictEqual(buggy.status, "COUNTEREXAMPLE")
          assert.strictEqual(buggy.counterexamples.length, 1)
          const failure = firstCounterexample(buggy)
          assert.isTrue(failure.trace.some((event) => event.kind === "assert"))
          assert.strictEqual(buggy.prefixStats[""]?.fail, 1)

          const replayed = yield* engine.replay(scenario.buggy.source, failure.decisions)
          assert.strictEqual(replayed.status, "COUNTEREXAMPLE")
          assert.deepStrictEqual(replayed.counterexamples, [failure])
          assert.strictEqual(replayed.metrics.branches, 1)

          const fixed = yield* engine.checkSource(scenario.fixed.source)
          assert.strictEqual(fixed.status, "PASS")
          assert.isFalse(fixed.truncated)
          assert.isAbove(fixed.metrics.completed, 0)
          assert.isFalse(fixed.statOverflow)
          assert.strictEqual(fixed.prefixStats[""]?.pass, fixed.metrics.completed)
          assert.isNotNull(fixed.firstPassBranchPath)

          const firstPass = yield* engine.inspectPath(scenario.fixed.source, fixed.firstPassBranchPath ?? [])
          assert.strictEqual(firstPass.data.terminal.kind, "pass")
        })
    )
  }
})

it.live("interrupting a check stops the VM", () =>
  Effect.gen(function* interruptingCheckStopsVM() {
    const engine = yield* ForkCheckEngine

    const unfinished = yield* engine
      .checkSource(model("while (true) {}"), { timeoutMs: 60_000 })
      .pipe(Effect.timeoutOption("50 millis"))

    assert.isTrue(Option.isNone(unfinished))
  }).pipe(Effect.provide(ForkCheckNodeLayer))
)
