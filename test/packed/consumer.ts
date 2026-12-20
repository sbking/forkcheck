import { Effect, Schema } from "effect"
import {
  agentGuide,
  checkFile,
  checkSource,
  findScenario,
  formatResult,
  replay,
  replayFile,
  variantOf,
  type CheckAPI,
  type CheckOptionsInput,
  type ExploreAsyncOptions,
  type CheckResult,
  type Counterexample,
} from "forkcheck"
import * as browser from "forkcheck/browser"
import { CheckResult as ResultSchema, ForkCheckEngine, ForkCheckNodeLayer } from "forkcheck/effect"

export function model(check: CheckAPI) {
  check.spawn("reader", () => check.yield("read"))
  check.join()
  const asyncOptions: ExploreAsyncOptions = { microtaskOrder: "fifo" }
  check.exploreAsync(
    async () => check.io("reply", () => 1),
    (n) => (n === 1 ? null : "wrong value"),
    asyncOptions
  )
}

const scenario = findScenario("fencing-lock")
if (!scenario) throw new Error("Missing fencing-lock scenario")

const options: CheckOptionsInput = { vm: "ts", strategy: "bfs", seed: 42, nowMs: 1 }
const source = variantOf(scenario, "buggy").source
const result: CheckResult = await checkSource(source, options)
const failure: Counterexample | undefined = result.counterexamples[0]
if (!failure || !formatResult(result).includes("Storage accepted stale token")) {
  throw new Error("Missing stale-write counterexample")
}

const file = await checkFile("example.forkcheck.ts")
const starter = file.counterexamples[0]
if (!starter) throw new Error("Expected the starter to lose an increment")

for (const repeated of [
  await replay(source, failure.decisions),
  await replayFile("example.forkcheck.ts", starter.decisions),
  await browser.replay(source, failure.decisions),
]) {
  if (repeated.status !== "COUNTEREXAMPLE" || repeated.metrics.branches !== 1) {
    throw new Error("Replay must reproduce the failure in one branch")
  }
}

const fixed = variantOf(scenario, "fixed").source
const node = await Effect.runPromise(
  ForkCheckEngine.use((engine) => engine.checkSource(fixed)).pipe(Effect.provide(ForkCheckNodeLayer))
)
const worker: CheckResult = await browser.checkSource(fixed)
for (const report of [node, worker]) {
  const checked = Schema.decodeUnknownSync(ResultSchema)(report)
  if (checked.status !== "PASS" || checked.metrics.completed === 0) throw new Error("Expected the fix to pass")
}
if (agentGuide !== browser.agentGuide) throw new Error("Mismatched agent guides")
