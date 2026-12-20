import { NodeServices } from "@effect/platform-node"
import { assert, it, layer } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"

import * as browser from "../src/browser.ts"
import { CheckResult, ForkCheckEngine, ForkCheckNodeLayer } from "../src/effect.ts"
import {
  agentGuide,
  checkFile,
  checkSource,
  findScenario,
  formatResult,
  replay,
  replayFile,
  scenarios,
  variantOf,
} from "../src/index.ts"

const examples = /```ts\n(?<source>[\s\S]*?)\n```/gu

it.effect("the Promise API and browser layer agree on the built-in models", () =>
  Effect.gen(function* scenarioApi() {
    assert.lengthOf(scenarios, 8)
    assert.isUndefined(findScenario("unknown"))
    const entry = findScenario("fencing-lock")
    assert.isDefined(entry)
    const { source } = variantOf(entry, "buggy")
    const result = yield* Effect.promise(() => checkSource(source))
    const verified = yield* Schema.decodeEffect(CheckResult)(result)
    assert.strictEqual(verified.status, "COUNTEREXAMPLE")
    const [failure] = result.counterexamples
    assert.isDefined(failure)
    assert.include(formatResult(result), "locals: token=1")

    const web = yield* browser.SourceCheckEngine.use((engine) => engine.checkSource(source)).pipe(
      Effect.provide(browser.ForkCheckBrowserLayer)
    )

    assert.deepStrictEqual(web.counterexamples, result.counterexamples)
    const repeated = yield* Effect.promise(() => replay(source, failure.decisions))
    assert.deepStrictEqual(repeated.counterexamples, result.counterexamples)
    const fixed = yield* Effect.promise(() => browser.checkSource(variantOf(entry, "fixed").source))
    assert.strictEqual(fixed.status, "PASS")
  })
)

it.effect("the offline guide replays two bugs and closes a three-state cycle", () =>
  Effect.gen(function* guideModels() {
    const models = [...agentGuide.matchAll(examples)]
    assert.lengthOf(models, 3)

    for (const [index, match] of models.entries()) {
      const source = match.groups?.source
      assert.isDefined(source)
      const found = yield* Effect.promise(() => browser.checkSource(source))
      if (index === 2) {
        assert.strictEqual(found.status, "PASS")
        assert.strictEqual(found.metrics.statesVisited, 3)
        assert.strictEqual(found.metrics.completed, 0)
        assert.isAbove(found.metrics.dedupPruned, 0)
        continue
      }
      const [failure] = found.counterexamples
      assert.isDefined(failure)
      const repeated = yield* Effect.promise(() => browser.replay(source, failure.decisions))
      assert.deepStrictEqual(repeated.counterexamples, [failure])
    }
  })
)

layer(NodeServices.layer)("file API", (test) => {
  test.effect("checks and replays files through the public API and propagates tagged errors", () =>
    Effect.gen(function* fileApi() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = path.join(dir, "check.ts")
      yield* fs.writeFileString(path.join(dir, "helper.ts"), "export const value = 0")
      yield* fs.writeFileString(
        file,
        'import {value} from "./helper"\nexport default m => m.assert(value === 1, "wrong")'
      )
      const result = yield* Effect.promise(() => checkFile(file))
      assert.strictEqual(result.counterexamples[0]?.message, "wrong")
      const replayed = yield* Effect.promise(() => replayFile(file, []))
      assert.deepStrictEqual(replayed.counterexamples, result.counterexamples)

      const invalid = yield* ForkCheckEngine.use((engine) => engine.checkSource('import "node:fs"')).pipe(
        Effect.provide(ForkCheckNodeLayer),
        Effect.flip
      )

      assert.instanceOf(invalid, browser.UnsupportedImportError)
    }).pipe(Effect.scoped)
  )
})
