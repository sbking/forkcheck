import { assert, layer } from "@effect/vitest"
import type { Layer } from "effect"
import { Effect, FileSystem, Option } from "effect"
import { expectTypeOf } from "vitest"

import { RustRunnerError } from "../src/domain/errors/rust-runner-error.ts"
import type { ForkScriptVm } from "../src/runtime/forkscript-vm.ts"
import type { TypeScriptStripper } from "../src/runtime/typescript-stripper.ts"
import { RustRunner } from "../src/services/rust-runner.ts"
import { ForkCheckBrowserLayer, SourceCheckEngine } from "../src/services/source-check-engine.ts"

const source = "export default function model(m) { m.assert(!m.maybe('fail'), 'boom') }"

layer(ForkCheckBrowserLayer)("browser source checking", (it) => {
  it.effect("checks source and catalog models without filesystem or native capabilities", () =>
    Effect.gen(function* browserCapabilities() {
      expectTypeOf<Layer.Services<typeof SourceCheckEngine.layer>>().toEqualTypeOf<TypeScriptStripper | ForkScriptVm>()
      expectTypeOf<Layer.Services<typeof ForkCheckBrowserLayer>>().toBeNever()
      assert.isTrue(Option.isNone(yield* Effect.serviceOption(FileSystem.FileSystem)))
      assert.isTrue(Option.isNone(yield* Effect.serviceOption(RustRunner)))

      const engine = yield* SourceCheckEngine
      assert.notProperty(engine, "checkFile")
      const result = yield* engine.checkSource(source, { recordTree: true })
      assert.strictEqual(result.status, "COUNTEREXAMPLE")
      assert.isDefined(result.tree)
      assert.isAbove(result.tree.length, 0)
      assert.strictEqual(result.counterexamples[0]?.message, "boom")

      const fixed = yield* engine.checkModelById("fencing-lock", "fixed")
      assert.strictEqual(fixed.status, "PASS")
      assert.notProperty(fixed, "tree")

      const unavailable = yield* Effect.flip(engine.checkSource(source, { vm: "rust" }))
      assert.instanceOf(unavailable, RustRunnerError)
      assert.strictEqual(unavailable.reason, "Unavailable")
    })
  )

  it.effect("replays one decision and keeps path inspection, expansion and probes prefix-scoped", () =>
    Effect.gen(function* browserPaths() {
      const engine = yield* SourceCheckEngine
      const replay = yield* engine.replay(source, [1])
      assert.strictEqual(replay.metrics.branches, 1)
      assert.strictEqual(replay.status, "COUNTEREXAMPLE")
      assert.deepStrictEqual(replay.counterexamples[0]?.decisions.map(Number), [1])
      assert.notProperty(replay, "tree")

      const inspection = yield* engine.inspectPath(source, [1])
      assert.strictEqual(inspection.data.terminal.kind, "fail")
      assert.strictEqual(inspection.data.terminal.message, "boom")

      const expansion = yield* engine.expandPrefix(source, [])
      assert.deepStrictEqual(
        expansion.nodes.map((node) => node.kind),
        ["choice", "pass", "fail"]
      )

      const probe = yield* engine.probePrefix(source, [0])
      assert.strictEqual(probe.status, "PASS")
      assert.deepStrictEqual(probe.prefix.map(Number), [0])
      assert.deepStrictEqual(probe.counterexamples, [])
      assert.strictEqual(probe.prefixStats["0"]?.pass, 1)
      assert.notProperty(probe, "actors")
      assert.notProperty(probe, "tree")
    })
  )
})
