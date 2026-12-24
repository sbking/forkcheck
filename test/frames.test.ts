import { assert, layer } from "@effect/vitest"
import { Array as Arr, Effect, Order } from "effect"

import { GuestExecutionError } from "../src/domain/errors/guest-execution-error.ts"
import type { CheckResult } from "../src/domain/result.ts"
import type { ActorFrame, Counterexample, PrefixStat, PrefixStats, TraceEvent } from "../src/domain/trace.ts"
import { scenarios } from "../src/models/index.ts"
import { ForkCheckNodeLayer } from "../src/node.ts"
import { ForkCheckEngine } from "../src/services/fork-check-engine.ts"
import { capCases, exactCounterCases } from "./counters.ts"

const model = (body: string) => `export default function model(m) {\n${body}\n}\n`

const sourceOf = (id: string) => {
  const found = scenarios.find((scenario) => scenario.meta.id === id)
  assert.isDefined(found, `no scenario named ${id}`)

  return found
}

const lineOf = (source: string, text: string): number => {
  const lines = source.split("\n")
  const matches = lines.flatMap((line, index) => (line.includes(text) ? [index + 1] : []))
  assert.strictEqual(matches.length, 1, `expected one line containing ${text}, found ${matches.length}`)
  const [line] = matches
  assert.isDefined(line)

  return line
}

const firstCounterexample = (result: CheckResult): Counterexample => {
  const [failure] = result.counterexamples
  assert.isDefined(failure, `expected a counterexample, got ${result.status}`)

  return failure
}

const lastEventOf = (trace: readonly TraceEvent[]): TraceEvent => {
  const last = trace.at(-1)
  assert.isDefined(last, "the trace is empty")

  return last
}

const rootStatOf = (stats: PrefixStats): PrefixStat => {
  const root = stats[""]
  assert.isDefined(root, "every search rolls its outcomes up into the root prefix")

  return root
}

const stepNamed = (trace: readonly TraceEvent[], event: string) => {
  const found = trace.find((entry) => entry.kind === "step" && entry.event === event)
  assert.isDefined(found, `no step "${event}"`)

  return found
}

const frameOf = (event: TraceEvent, actor: string): ActorFrame => {
  const frame = event.frames?.find((entry) => entry.actor === actor)
  assert.isDefined(frame, `no frame for ${actor}`)

  return frame
}

const localsOf = (frame: ActorFrame) => frame.locals?.map(({ name, value }) => [name, value])

const childrenOf = (stats: CheckResult["prefixStats"]) => {
  const children = new Map<string, PrefixStat[]>()

  for (const [key, stat] of Object.entries(stats)) {
    if (key === "") {
      continue
    }

    const parent = key.includes(",") ? key.slice(0, key.lastIndexOf(",")) : ""
    children.set(parent, [...(children.get(parent) ?? []), stat])
  }

  return children
}

layer(ForkCheckNodeLayer)("live actor frames", (it) => {
  it.effect(
    "cache-stampede: the reader is suspended on its m.yield line holding v1 while the writer moves the DB",
    () =>
      Effect.gen(function* cacheStampedeReaderSuspendedM() {
        const engine = yield* ForkCheckEngine
        const { source } = sourceOf("cache-stampede").buggy
        const yieldLine = lineOf(source, "check.yield(`loaded ")
        const updateLine = lineOf(source, "check.step(`updated DB to ")
        const populateLine = lineOf(source, 'check.step("cache", `populated with ')
        const assertLine = lineOf(source, "check.assert(")
        const loaded = [["loaded", `{"value": "v1", "version": 1}`]]

        const failure = firstCounterexample(yield* engine.checkSource(source))

        const loadedStep = stepNamed(failure.trace, "loaded v1 from DB")
        assert.strictEqual(loadedStep.line, yieldLine)
        assert.strictEqual(
          loadedStep.kind === "step" ? loadedStep.detail : undefined,
          `{"loaded": {"value": "v1", "version": 1}}`
        )
        const readerAtYield = frameOf(loadedStep, "reader")
        assert.deepStrictEqual([readerAtYield.line, readerAtYield.status], [yieldLine, "yielded"])
        assert.deepStrictEqual(localsOf(readerAtYield), loaded)
        assert.deepStrictEqual(readerAtYield.locals?.[0]?.tree, [
          "object",
          [
            ["value", ["string", "v1"]],
            ["version", ["number", "1"]],
          ],
        ])

        const update = stepNamed(failure.trace, "updated DB to v2")
        assert.strictEqual(update.line, updateLine)
        const reader = frameOf(update, "reader")
        assert.deepStrictEqual([reader.line, reader.status], [yieldLine, "yielded"])
        assert.deepStrictEqual(localsOf(reader), loaded)
        const writer = frameOf(update, "writer")
        assert.deepStrictEqual([writer.line, writer.status, writer.locals], [updateLine, "running", undefined])

        const schedules = failure.trace.filter((entry) => entry.kind === "schedule")
        assert.isNotEmpty(schedules)

        for (const schedule of schedules) {
          assert.strictEqual(schedule.line, frameOf(schedule, schedule.actor).line)
        }

        const populated = stepNamed(failure.trace, "populated with v1")
        assert.strictEqual(populated.line, populateLine)
        assert.strictEqual(frameOf(populated, "reader").status, "running")

        const failed = lastEventOf(failure.trace)
        assert.strictEqual(failed.kind, "assert")
        assert.strictEqual(failed.line, assertLine)
        assert.deepStrictEqual(
          failed.frames?.map(({ actor, locals, status }) => [String(actor), status, locals]),
          [
            ["reader", "done", undefined],
            ["writer", "done", undefined],
          ]
        )
      })
  )

  it.effect("fencing-lock: writerA pauses with its token while the lease hands writerB a newer one", () =>
    Effect.gen(function* fencingLockWriterAPausesToken() {
      const engine = yield* ForkCheckEngine
      const { source } = sourceOf("fencing-lock").buggy
      const pauseLine = lineOf(source, 'check.yield("pauses for GC", { token })')
      const gcChoiceLine = lineOf(source, 'check.maybe("A pauses for GC")')

      const failure = firstCounterexample(yield* engine.checkSource(source))
      const gcChoice = failure.trace.find((entry) => entry.kind === "choice" && entry.label === "A pauses for GC")
      assert.strictEqual(gcChoice?.line, gcChoiceLine)

      const handoff = stepNamed(failure.trace, "acquires lease (token 2)")
      assert.strictEqual(handoff.kind === "step" ? handoff.actor : undefined, "writerB")
      const writerA = frameOf(handoff, "writerA")
      assert.deepStrictEqual([writerA.line, writerA.status], [pauseLine, "yielded"])
      assert.deepStrictEqual(localsOf(writerA), [["token", "1"]])
      assert.deepStrictEqual(
        handoff.frames?.map(({ actor }) => actor),
        ["writerA", "lease"]
      )
      assert.strictEqual(frameOf(handoff, "lease").status, "running")

      const failed = lastEventOf(failure.trace)
      assert.strictEqual(failed.kind, "assert")
      assert.strictEqual(failed.line, lineOf(source, "check.assert("))
      assert.strictEqual(frameOf(failed, "writerA").status, "running")
    })
  )

  it.effect("waitUntil parks an actor as waiting, m.locals snapshots explicitly, and lines survive replay", () =>
    Effect.gen(function* waitUntilParksActorAsWaiting() {
      const engine = yield* ForkCheckEngine

      const source = model(`
        let flag = false
        m.spawn('a', () => {
          const attempt = 1
          m.locals({ attempt, label: 'first' })
          m.waitUntil(() => flag)
          m.step('woke')
        })
        m.spawn('b', () => {
          flag = true
          m.step('set flag')
        })
        m.join()
        m.assert(false, 'done')
      `)

      const result = yield* engine.checkSource(source, { findAll: true })
      assert.strictEqual(result.counterexamples.length, 2)

      const aFirst = result.counterexamples.find((failure) =>
        failure.trace.some((entry) => entry.kind === "schedule" && entry.actor === "a" && entry.index === 0)
      )

      assert.isDefined(aFirst, "a counterexample where actor a runs first")

      const setFlag = stepNamed(aFirst.trace, "set flag")
      const a = frameOf(setFlag, "a")
      assert.deepStrictEqual([a.line, a.status], [lineOf(source, "m.waitUntil("), "waiting"])
      assert.deepStrictEqual(localsOf(a), [
        ["attempt", "1"],
        ["label", `"first"`],
      ])
      assert.strictEqual(stepNamed(aFirst.trace, "woke").line, lineOf(source, "m.step('woke')"))

      const replayed = yield* engine.replay(source, aFirst.decisions)
      assert.deepStrictEqual(replayed.counterexamples, [aFirst])
      const spine = yield* engine.inspectPath(source, aFirst.branchPath)
      assert.deepStrictEqual(spine.data.trace, aFirst.trace)
    })
  )

  it.effect("m.locals outside an actor fails with the model's own line", () =>
    Effect.gen(function* mLocalsOutsideActorFails() {
      const engine = yield* ForkCheckEngine
      const error = yield* Effect.flip(engine.checkSource(model(`m.step('fine')\n  m.locals({ x: 1 })`)))
      assert.strictEqual(error._tag, "GuestExecutionError")
      assert.include(error.message, "locals() can only be called inside a spawned actor")
    })
  )

  it.effect("models without actors record lines but no frames", () =>
    Effect.gen(function* modelsWithoutActorsRecordLines() {
      const engine = yield* ForkCheckEngine
      const source = model(`  const n = m.choose('n', [1, 2])\n  m.assert(n === 1, 'two')`)
      const failure = firstCounterexample(yield* engine.checkSource(source))
      assert.deepStrictEqual(
        failure.trace.map((entry) => [entry.kind, entry.line, entry.frames]),
        [
          ["choice", 2, undefined],
          ["assert", 3, undefined],
        ]
      )
    })
  )

  it.effect("instrumentation keeps runtime error lines and columns on the model's own text", () =>
    Effect.gen(function* instrumentationKeepsRuntimeErrorLines() {
      const engine = yield* ForkCheckEngine

      const locate = (source: string) =>
        Effect.map(Effect.flip(engine.checkSource(source)), (failure) => {
          assert.instanceOf(failure, GuestExecutionError)

          return failure.modelLocation
        })

      const plainLine = `  void 'aaaa'; void 'bbbb'; const s = null; s.x`
      const plain = yield* locate(model(plainLine))
      assert.isDefined(plain)
      assert.strictEqual(plain.line, 2)
      const offset = plain.column - plainLine.indexOf("s.x")
      assert.isAtLeast(offset, 0)
      assert.isAtMost(offset, 2)

      const variants = [
        { source: model(`  m.step('a'); m.step('b'); const s = null; s.x`), line: 2 },
        { source: model(`  const pad: number = 1; m.step('a' as string); const s: any = null; s.x`), line: 2 },
        {
          source: `type Api = { step(e: string): void }
export default (m: Api) => { m.step('a'); const s: Api | null = null; s!.x }`,
          line: 2,
        },
      ]

      for (const { line, source } of variants) {
        const text = source.split("\n")[line - 1]
        assert.isDefined(text)
        assert.deepStrictEqual(yield* locate(source), { line, column: text.search(/s!?\.x/u) + offset }, source)
      }
    })
  )

  it.effect("each call keeps its own line: nested multiline calls, and none for an uninstrumented call", () =>
    Effect.gen(function* eachCallKeepsItsOwnLine() {
      const engine = yield* ForkCheckEngine

      const nested = model(["  m.assert(", "    m.maybe('ok'),", "    'failed')"].join("\n"))

      const failure = firstCounterexample(yield* engine.checkSource(nested))
      assert.deepStrictEqual(
        failure.trace.map((event) => [event.kind, event.line]),
        [
          ["choice", 3],
          ["assert", 2],
        ]
      )

      const computed = model(
        [
          "  m.step('first')",
          "  m['step']('second')",
          "  m.spawn('a', () => {",
          "    m.yield('paused')",
          "    m['step']('unseen')",
          "  })",
          "  m.join()",
          "  m.assert(false, 'stop')",
        ].join("\n")
      )

      const { trace } = firstCounterexample(yield* engine.checkSource(computed))
      assert.strictEqual(stepNamed(trace, "first").line, 2)
      assert.isUndefined(stepNamed(trace, "second").line)
      const unseen = stepNamed(trace, "unseen")
      assert.isUndefined(unseen.line)
      assert.deepStrictEqual([frameOf(unseen, "a").line, frameOf(unseen, "a").status], [5, "running"])
      assert.strictEqual(trace.at(-1)?.line, 9)
    })
  )

  it.effect("actors sharing a name keep distinct actorIds, and m.yield steps say so", () =>
    Effect.gen(function* actorsSharingNameKeepDistinct() {
      const engine = yield* ForkCheckEngine

      const source = model(
        [
          "  m.spawn('w', () => { m.yield('first paused'); m.step('first resumed') })",
          "  m.spawn('w', () => { m.yield('second paused'); m.step('second resumed') })",
          "  m.join()",
          "  m.assert(false, 'end')",
        ].join("\n")
      )

      const result = yield* engine.checkSource(source, { findAll: true, maxCounterexamples: 64 })
      assert.isAbove(result.counterexamples.length, 1)

      for (const failure of result.counterexamples) {
        for (const event of failure.trace) {
          assert.deepStrictEqual(
            event.frames?.map(({ actor, actorId }) => [String(actor), actorId]),
            [
              ["w", 0],
              ["w", 1],
            ]
          )
          const { frames } = event
          assert.isDefined(frames)
          const running = frames.filter((frame) => frame.status === "running")

          if (event.kind === "step") {
            const paused = event.event.endsWith("paused")
            const own = frames[event.event.startsWith("first") ? 0 : 1]
            assert.isDefined(own)
            assert.strictEqual(event.fromYield, paused ? true : undefined)
            assert.deepStrictEqual([own.line, own.status], [event.line, paused ? "yielded" : "running"])
            assert.deepStrictEqual(
              running.map(({ actorId }) => actorId),
              paused ? [] : [own.actorId]
            )
          }

          if (event.kind === "schedule") {
            const pickedFrame = frames[event.actorId]
            assert.isDefined(pickedFrame)
            assert.strictEqual(event.line, pickedFrame.line)
            assert.strictEqual(String(event.actor), "w")
          }
        }
      }

      const picked = result.counterexamples.flatMap((failure) =>
        failure.trace.flatMap((event) => (event.kind === "schedule" ? [event.actorId] : []))
      )

      assert.deepStrictEqual(Arr.sort(Arr.dedupe(picked), Order.Number), [0, 1])
    })
  )
})

const countersOf = (metrics: CheckResult["metrics"]) => [
  metrics.continuationsCaptured,
  metrics.continuationsResumed,
  metrics.worldsForked,
]

layer(ForkCheckNodeLayer)("live VM counters", (it) => {
  it.effect("count exactly: choices, empty and branching async schedules, replays, and forced prefixes", () =>
    Effect.gen(function* countExactlyChoicesEmptyBranching() {
      const engine = yield* ForkCheckEngine

      for (const { counters, name, source } of exactCounterCases) {
        const result = yield* engine.checkSource(source)
        assert.deepStrictEqual(countersOf(result.metrics), [...counters.search], `${name}: search`)
        const [failure] = result.counterexamples

        if (counters.replay !== undefined) {
          assert.isDefined(failure, `${name}: a counterexample to replay`)
          const replayed = yield* engine.replay(source, failure.decisions)
          assert.deepStrictEqual(countersOf(replayed.metrics), [...counters.replay], `${name}: replay`)
        }

        if (counters.probe !== undefined) {
          const probe = yield* engine.probePrefix(source, counters.probe.prefix)
          assert.deepStrictEqual(countersOf(probe.metrics), [...counters.probe.counters], `${name}: probe`)
        }
      }
    })
  )

  for (const scenario of scenarios) {
    it.effect(
      `${scenario.meta.id}: count continuation captures, resumptions, and forked worlds`,
      () =>
        Effect.gen(function* countContinuationCapturesResumptionsForked() {
          const engine = yield* ForkCheckEngine

          for (const variant of ["buggy", "fixed"] as const) {
            const result = yield* engine.checkSource(scenario[variant].source)
            const { continuationsCaptured, continuationsResumed, worldsForked } = result.metrics
            const name = `${scenario.meta.id}:${variant}`
            assert.isAbove(continuationsCaptured, 0, name)
            assert.isAbove(continuationsResumed, 0, name)
            assert.isAbove(worldsForked, 0, name)
            assert.isAtMost(worldsForked, continuationsResumed, name)
            const again = yield* engine.checkSource(scenario[variant].source)
            assert.deepStrictEqual(again.metrics, result.metrics, name)
          }
        }),
      // Four full searches. The TypeScript engine takes about five seconds for the largest on a shared CI machine.
      { timeout: 30_000 }
    )
  }
})

layer(ForkCheckNodeLayer)("findAll counterexample cap", (it) => {
  it.effect("truncates only when the cap leaves a branch unexplored", () =>
    Effect.gen(function* truncatesCapLeavesBranchUnexplored() {
      const engine = yield* ForkCheckEngine

      for (const { capped, maxCounterexamples, name, source } of capCases) {
        for (const strategy of ["dfs", "bfs"] as const) {
          const result = yield* engine.checkSource(source, { findAll: true, maxCounterexamples, strategy })
          const label = `${name} (${strategy}, cap ${maxCounterexamples})`
          assert.strictEqual(result.status, "COUNTEREXAMPLE", label)
          assert.strictEqual(result.truncated, capped, label)
          assert.deepStrictEqual(result.reasons, capped ? ["maxCounterexamples"] : [], label)
          assert.strictEqual(
            result.counterexamples.length,
            Math.min(maxCounterexamples, rootStatOf(result.prefixStats).fail)
          )
        }
      }
    })
  )
})

layer(ForkCheckNodeLayer)("findAll failure heatmap", (it) => {
  for (const scenario of scenarios) {
    it.effect(`${scenario.meta.id}: findAll rolls every explored leaf up into its prefixes`, () =>
      Effect.gen(function* findAllRollsLeavesIntoPrefixes() {
        const engine = yield* ForkCheckEngine
        const { source } = scenario.buggy
        const single = yield* engine.checkSource(source)

        const all = yield* engine.checkSource(source, {
          findAll: true,
          maxCounterexamples: 64,
          recordTree: true,
          maxTreeNodes: 100_000,
        })

        const root = rootStatOf(all.prefixStats)
        assert.strictEqual(all.status, "COUNTEREXAMPLE")
        assert.isFalse(all.statOverflow)
        assert.strictEqual(root.fail, all.counterexamples.length)
        assert.isAtLeast(root.fail, single.counterexamples.length)
        assert.deepStrictEqual(all.counterexamples[0], single.counterexamples[0])
        assert.strictEqual(root.pass, all.metrics.completed)
        assert.strictEqual(root.pruned, all.metrics.assumptionsPruned)

        const { tree } = all
        assert.isDefined(tree)
        const leaves = (kind: string) => tree.filter((node) => node.kind === kind).length
        assert.deepStrictEqual([root.pass, root.fail, root.pruned], [leaves("pass"), leaves("fail"), leaves("pruned")])

        for (const failure of all.counterexamples) {
          for (let depth = 0; depth <= failure.branchPath.length; depth += 1) {
            const stat = all.prefixStats[failure.branchPath.slice(0, depth).join(",")]
            assert.isDefined(stat)
            assert.isAtLeast(stat.fail, 1)
            assert.deepStrictEqual(stat.failPath?.slice(0, depth), failure.branchPath.slice(0, depth))
          }
        }

        if (all.reasons.length === 0) {
          for (const [key, children] of childrenOf(all.prefixStats)) {
            const parent = all.prefixStats[key]
            assert.isDefined(parent)

            for (const column of ["pass", "fail", "pruned", "trunc"] as const) {
              const sum = children.reduce((total, child) => total + child[column], 0)
              assert.strictEqual(sum, parent[column], `${scenario.meta.id} prefix "${key}" ${column}`)
            }
          }
        }
      })
    )
  }

  it.effect("cache-stampede and fencing-lock: exact full-tree outcome counts", () =>
    Effect.gen(function* cacheStampedeFencingLockExact() {
      const engine = yield* ForkCheckEngine

      for (const id of ["cache-stampede", "fencing-lock"]) {
        const result = yield* engine.checkSource(sourceOf(id).buggy.source, {
          findAll: true,
          maxCounterexamples: 64,
          recordTree: true,
          maxTreeNodes: 100_000,
        })

        assert.deepStrictEqual(result.reasons, [], id)
        const root = rootStatOf(result.prefixStats)
        assert.isAbove(root.pass, 0, id)
        assert.isAbove(root.fail, 0, id)
        assert.strictEqual(root.pass + root.fail + root.pruned + root.trunc, result.metrics.branches, id)
      }
    })
  )
})
