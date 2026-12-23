import { assert, describe, layer } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"

import { GuestExecutionError } from "../src/domain/errors/guest-execution-error.ts"
import type { CheckMetrics, CheckResult } from "../src/domain/result.ts"
import type { PrefixStat } from "../src/domain/trace.ts"
import { scenarios } from "../src/models/index.ts"
import { ForkCheckNodeLayer } from "../src/node.ts"
import { ForkCheckEngine } from "../src/services/fork-check-engine.ts"
import { capCases, exactCounterCases } from "./counters.ts"

const rustAvailable = process.env.FORKCHECK_REQUIRE_RUST === "1" || process.env.FORKCHECK_RUST_RUNNER !== undefined

const variants = scenarios.flatMap((scenario) =>
  (["buggy", "fixed"] as const).map((variant) => ({
    name: `${scenario.meta.id}:${variant}`,
    source: scenario[variant].source,
  }))
)

const buggySourceOf = (id: string): string => {
  const found = scenarios.find((scenario) => scenario.meta.id === id)
  assert.isDefined(found, `no scenario named ${id}`)

  return found.buggy.source
}

const rootStatOf = (result: CheckResult): PrefixStat => {
  const root = result.prefixStats[""]
  assert.isDefined(root, "every search rolls its outcomes up into the root prefix")

  return root
}

const untimed = <A extends { readonly metrics: { readonly elapsedMs: number } }>(result: A) => ({
  ...result,
  vm: undefined,
  metrics: { ...result.metrics, elapsedMs: 0 },
})

const countersOf = (metrics: CheckMetrics) => [
  metrics.continuationsCaptured,
  metrics.continuationsResumed,
  metrics.worldsForked,
]

describe.runIf(rustAvailable)("TypeScript VM ↔ Rust VM parity", () => {
  layer(ForkCheckNodeLayer)("ForkCheckEngine on both VMs", (it) => {
    it.effect("runs a helper with its own locals inside finally on both VMs", () =>
      Effect.gen(function* finallyHelpers() {
        const engine = yield* ForkCheckEngine
        // The expected balance is right only when the helper reads its own `refund` on every way out of the try.
        const model = (expected: number) => `export default function model(check) {
          let balance = 100
          const how = check.choose("transfer ends by", ["return", "throw", "end"])
          const transfer = () => {
            balance -= 30
            try {
              if (how === "return") return
              if (how === "throw") throw new Error("declined")
            } finally {
              const settle = () => { const refund = 30; const apply = () => refund; balance += apply() }
              settle()
            }
          }
          try { transfer() } catch {}
          check.assert(balance === ${expected}, "balance " + balance)
        }`

        for (const vm of ["ts", "rust"] as const) {
          const correct = yield* engine.checkSource(model(100), { vm })
          assert.strictEqual(correct.status, "PASS", vm)
          assert.strictEqual(correct.metrics.completed, 3, vm)
          const broken = yield* engine.checkSource(model(70), { vm })
          assert.strictEqual(broken.status, "COUNTEREXAMPLE", vm)
        }
      })
    )

    it.effect("maps execution failures to the same model line and column on both VMs", () =>
      Effect.gen(function* executionLocation() {
        const engine = yield* ForkCheckEngine
        const source = "export default function model(m) {\n  const state = null\n  return state.missing\n}"
        const ts = yield* Effect.flip(engine.checkSource(source, { vm: "ts" }))
        const rust = yield* Effect.flip(engine.checkSource(source, { vm: "rust" }))
        assert.instanceOf(ts, GuestExecutionError)
        assert.instanceOf(rust, GuestExecutionError)
        assert.deepStrictEqual(ts.modelLocation, { line: 3, column: 9 })
        assert.deepStrictEqual(rust.modelLocation, ts.modelLocation)
      })
    )

    it.effect("checks and replays a linked TS model on both VMs with original line numbers", () =>
      Effect.gen(function* fileParity() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const engine = yield* ForkCheckEngine
        const dir = yield* fs.makeTempDirectoryScoped()
        const model = path.join(dir, "transfer.ts")
        yield* fs.writeFileString(path.join(dir, "fees.ts"), "export default (amount: number) => amount + 1")
        yield* fs.writeFileString(
          model,
          [
            'import charge from "./fees"',
            "export default function model(m) {",
            '  const debit = m.choose("amount", [0, 1])',
            '  m.assert(charge(debit) < 2, "overdrawn")',
            "}",
          ].join("\n")
        )
        const ts = yield* engine.checkFile(model, { vm: "ts" })
        const rust = yield* engine.checkFile(model, { vm: "rust" })
        assert.deepStrictEqual(untimed(rust), untimed(ts))
        const [failure] = rust.counterexamples
        assert.isDefined(failure)
        assert.strictEqual(failure.trace.at(-1)?.line, 4)
        const replay = yield* engine.replayFile(model, failure.decisions, { vm: "rust" })
        assert.deepStrictEqual(replay.counterexamples, [failure])
      }).pipe(Effect.scoped)
    )

    for (const { name, source } of variants) {
      it.effect(`${name}: identical verdicts, traces, rollups, replays, spines, and expansions`, () =>
        Effect.gen(function* identicalVerdictsTracesRollupsReplays() {
          const engine = yield* ForkCheckEngine

          const [ts, rust] = yield* Effect.all(
            [
              engine.checkSource(source, { vm: "ts", recordTree: true }),
              engine.checkSource(source, { vm: "rust", recordTree: true }),
            ],
            { concurrency: 2 }
          )

          assert.deepStrictEqual({ ...rust, vm: "ts" }, ts)

          for (const failure of ts.counterexamples) {
            const [tsReplay, rustReplay] = yield* Effect.all(
              [
                engine.replay(source, failure.decisions, { vm: "ts" }),
                engine.replay(source, failure.decisions, { vm: "rust" }),
              ],
              { concurrency: 2 }
            )

            assert.deepStrictEqual({ ...rustReplay, vm: "ts" }, tsReplay)
            assert.deepStrictEqual(rustReplay.counterexamples, [failure])
          }

          const path = ts.counterexamples[0]?.branchPath ?? ts.firstPassBranchPath ?? []

          const [tsSpine, rustSpine] = yield* Effect.all(
            [engine.inspectPath(source, path, { vm: "ts" }), engine.inspectPath(source, path, { vm: "rust" })],
            { concurrency: 2 }
          )

          assert.deepStrictEqual(rustSpine, tsSpine)

          const [tsExpansion, rustExpansion] = yield* Effect.all(
            [
              engine.expandPrefix(source, [], { vm: "ts", maxNodes: 56 }),
              engine.expandPrefix(source, [], { vm: "rust", maxNodes: 56 }),
            ],
            { concurrency: 2 }
          )

          assert.deepStrictEqual(rustExpansion, tsExpansion)

          const prefix = path.slice(0, 1)

          const [tsProbe, rustProbe] = yield* Effect.all(
            [engine.probePrefix(source, prefix, { vm: "ts" }), engine.probePrefix(source, prefix, { vm: "rust" })],
            { concurrency: 2 }
          )

          assert.deepStrictEqual(rustProbe, tsProbe)
        })
      )
    }

    for (const id of ["cache-stampede", "fencing-lock"]) {
      it.effect(`${id}: findAll heatmaps, live frames, and VM counters match`, () =>
        Effect.gen(function* findAllHeatmapsFramesAndCountersMatch() {
          const engine = yield* ForkCheckEngine
          const source = buggySourceOf(id)
          const options = { findAll: true, maxCounterexamples: 64, recordTree: true, maxTreeNodes: 100_000 } as const

          const [ts, rust] = yield* Effect.all(
            [
              engine.checkSource(source, { ...options, vm: "ts" }),
              engine.checkSource(source, { ...options, vm: "rust" }),
            ],
            { concurrency: 2 }
          )

          assert.deepStrictEqual(rust.prefixStats, ts.prefixStats)
          assert.deepStrictEqual(rust.metrics, ts.metrics)
          assert.deepStrictEqual(rust.counterexamples, ts.counterexamples)
          assert.deepStrictEqual({ ...rust, vm: "ts" }, ts)

          const root = rootStatOf(ts)
          assert.deepStrictEqual(ts.reasons, [])
          assert.strictEqual(root.fail, ts.counterexamples.length)
          assert.strictEqual(root.pass, ts.metrics.completed)
          assert.strictEqual(root.pass + root.fail + root.pruned + root.trunc, ts.metrics.branches)
          assert.isAbove(ts.metrics.continuationsCaptured, 0)
          assert.isAbove(ts.metrics.continuationsResumed, 0)
          assert.isAbove(ts.metrics.worldsForked, 0)
          assert.isTrue(
            ts.counterexamples.every((failure) =>
              failure.trace.some((event) => event.line !== undefined && (event.frames?.length ?? 0) > 0)
            )
          )
        })
      )
    }

    for (const { counters, name, source } of exactCounterCases) {
      it.effect(`${name}: identical exact VM counters for search, replay, and forced prefix`, () =>
        Effect.gen(function* identicalExactVMCountersSearch() {
          const engine = yield* ForkCheckEngine

          const [ts, rust] = yield* Effect.all(
            [engine.checkSource(source, { vm: "ts" }), engine.checkSource(source, { vm: "rust" })],
            { concurrency: 2 }
          )

          assert.deepStrictEqual(untimed(rust), untimed(ts))
          assert.deepStrictEqual(countersOf(rust.metrics), [...counters.search])

          if (counters.replay !== undefined) {
            const [firstFailure] = ts.counterexamples
            assert.isDefined(firstFailure, `${name}: a counterexample to replay`)
            const { decisions } = firstFailure

            const [tsReplay, rustReplay] = yield* Effect.all(
              [engine.replay(source, decisions, { vm: "ts" }), engine.replay(source, decisions, { vm: "rust" })],
              { concurrency: 2 }
            )

            assert.deepStrictEqual(untimed(rustReplay), untimed(tsReplay))
            assert.deepStrictEqual(countersOf(rustReplay.metrics), [...counters.replay])
          }

          if (counters.probe !== undefined) {
            const { prefix } = counters.probe

            const [tsProbe, rustProbe] = yield* Effect.all(
              [engine.probePrefix(source, prefix, { vm: "ts" }), engine.probePrefix(source, prefix, { vm: "rust" })],
              { concurrency: 2 }
            )

            assert.deepStrictEqual(untimed(rustProbe), untimed(tsProbe))
            assert.deepStrictEqual(countersOf(rustProbe.metrics), [...counters.probe.counters])
          }
        })
      )
    }

    it.effect("counterexample caps truncate identically, and only when they leave a branch unexplored", () =>
      Effect.gen(function* counterexampleCapsTruncateIdenticallyThey() {
        const engine = yield* ForkCheckEngine

        for (const { capped, maxCounterexamples, name, source } of capCases) {
          const options = { findAll: true, maxCounterexamples, recordTree: true } as const

          const [ts, rust] = yield* Effect.all(
            [
              engine.checkSource(source, { ...options, vm: "ts" }),
              engine.checkSource(source, { ...options, vm: "rust" }),
            ],
            { concurrency: 2 }
          )

          assert.deepStrictEqual(untimed(rust), untimed(ts), name)
          assert.strictEqual(rust.truncated, capped, name)
        }
      })
    )

    it.effect("actorIds, per-call lines, and m.yield steps match on both VMs", () =>
      Effect.gen(function* actorIdsLinesAndYieldStepsMatch() {
        const engine = yield* ForkCheckEngine

        const source = [
          "export default function model(m) {",
          "  m.spawn('w', () => { m.yield('first paused'); m['step']('first unseen') })",
          "  m.spawn('w', () => { m.yield('second paused'); m.step('second resumed') })",
          "  m.join()",
          "  m.assert(",
          "    m.maybe('end'),",
          "    'end')",
          "}",
        ].join("\n")

        const options = { findAll: true, maxCounterexamples: 64, recordTree: true } as const

        const [ts, rust] = yield* Effect.all(
          [
            engine.checkSource(source, { ...options, vm: "ts" }),
            engine.checkSource(source, { ...options, vm: "rust" }),
          ],
          { concurrency: 2 }
        )

        assert.deepStrictEqual(untimed(rust), untimed(ts))
        const events = rust.counterexamples.flatMap((failure) => failure.trace)
        assert.isTrue(events.some((event) => event.kind === "schedule" && event.actorId === 1))
        assert.isTrue(events.some((event) => event.kind === "step" && event.fromYield === true))
        assert.isTrue(events.some((event) => event.kind === "step" && event.line === undefined))

        for (const failure of rust.counterexamples) {
          assert.deepStrictEqual(
            failure.trace.slice(-2).map((event) => [event.kind, event.line]),
            [
              ["choice", 6],
              ["assert", 5],
            ]
          )
        }
      })
    )
  })
})
