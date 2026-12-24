import { Effect } from "effect"
import { assert, describe, expect, it } from "vitest"

import { checkSource, findScenario, formatResult, replay } from "../src/index.ts"
import { ForkCheckNodeLayer } from "../src/node.ts"
import { ForkCheckEngine } from "../src/services/fork-check-engine.ts"

const vms = process.env.FORKCHECK_REQUIRE_RUST === "1" ? (["ts", "rust"] as const) : (["ts"] as const)
const gate = `function gate() {
  let open
  const wait = new Promise(resolve => { open = resolve })
  return { wait, open }
}`

// Retain the parked try/finally and closure cycle from the singleflight-cache study.
const cache = (order: string, fixed: boolean) => `export default c => {
  c.exploreAsync(async () => {
    ${gate}
    const retired = gate(), fresh = gate()
    let pending, calls = 0
    async function read() {
      if (pending) return await pending
      const request = ++calls === 1 ? retired.wait : fresh.wait
      pending = request
      try { return await request }
      finally { ${fixed ? "if (pending === request)" : ""} pending = undefined }
    }
    const old = read()
    pending = undefined
    const current = read()
    let retry
    for (const event of "${order}") {
      if (event === "N") retry = read()
      if (event === "R") { retired.open("old"); await old }
      if (event === "F") { fresh.open("new"); await current }
    }
    return calls === 2 && await retry === "new"
  }, safe => safe ? null : "singleFlight")
}`

const store = (fixed: boolean) => `export default c => {
  c.exploreAsync(async () => {
    ${gate}
    const a = gate(), b = gate()
    let title = "base"
    async function rename(next, gate, ok) {
      const before = title
      title = next
      await gate.wait
      if (!ok ${fixed ? "&& title === next" : ""}) title = before
    }
    const first = rename("A", a, false), second = rename("B", b, true)
    b.open()
    await second
    a.open()
    await first
    return title
  }, title => title === "B" ? null : "stale rollback")
}`

const ordered = (source: string, order: "fifo" | "adversarial") =>
  source.trimEnd().replace(/,?\s*\)\s*\}$/u, `, { microtaskOrder: "${order}" })\n}`)

const traceSource = `export default function model(c) {
  c.exploreAsync(async () => {
    let n = 0
    async function inc() {
      const before = n
      const text: string = "🙂"; await Promise.resolve(text)
      n = before + 1
    }
    await Promise.all([inc(), inc()])
    return n
  }, n => n === 2 ? null : "lost update")
}`

const replaySource = `export default function model(c) {
  const value = { clock: Date.now(), date: new Date().getTime(), draws: [Math.random(), Math.random()] }
  const fault = c.maybe("fault")
  value.draws.push(Math.random())
  c.watch(() => value)
  c.assert(!fault, "sentinel")
}`

for (const vm of vms) {
  it(`records async data without running getters on ${vm}`, async () => {
    const source = `export default c => {
      c.exploreAsync(async () => {
        const pending = ["overdue"]
        return [{get next() { return pending.shift() }}]
      }, inbox => inbox[0].next === undefined ? null : "undelivered")
    }`
    const run = await checkSource(source, { vm })
    const [failure] = run.counterexamples
    expect(failure?.message).toBe("undelivered")
    const event = failure?.trace.find((e) => e.kind === "async")
    expect(event?.value).toContain("<accessor>")
    expect((await replay(source, [0, 0], { vm })).counterexamples).toEqual(run.counterexamples)
  })

  it(`passes unhandled rejection warnings through on ${vm}`, async () => {
    const source = `export default c => {
      c.exploreAsync(async () => {
        c.io("save", () => { throw Error("offline") })
        return 1
      }, () => null)
    }`
    const run = await checkSource(source, { vm })
    assert.equal(run.status, "PASS")
    expect(run.warnings?.[0]?.message).toMatch(/Unhandled rejection.*offline/)
    expect(formatResult(run)).toMatch(/Warning.*offline/)
    const handled = source.replace('throw Error("offline") })', 'throw Error("offline") }).catch(() => {})')
    expect((await checkSource(handled, { vm })).warnings).toBeUndefined()
  })

  it(`counts identical warnings without combining different rejections on ${vm}`, async () => {
    const source = `export default c=>{
      c.maybe("a");c.maybe("b")
      c.exploreAsync(async()=>{
        Promise.reject(new Error("one"))
        Promise.reject(new Error("two"))
        return 1
      },()=>null)
    }`
    const run = await checkSource(source, { vm })
    assert.equal(run.status, "PASS")
    expect(run.warnings?.map((w) => w.count)).toEqual([4, 4])
    const output = formatResult(run)
    expect(output.match(/^Warning.*\(4 occurrences\)/gm)).toHaveLength(2)
    expect(output).toMatch(/Warning.*one/)
    expect(output).toMatch(/Warning.*two/)
  })

  it(`marks a partial async fork and preserves the selected leaf on ${vm}`, async () => {
    const source = `export default c => {
      c.exploreAsync(async () => Promise.race([c.io("a", () => 0),c.io("b", () => 1)]),
        n => n ? "late" : null, {maxBranches:1})
    }`
    const [expansion, inspection, full, child] = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* ForkCheckEngine
        return [
          yield* engine.expandPrefix(source, [], { vm }),
          yield* engine.inspectPath(source, [0], { vm }),
          yield* engine.expandPrefix(source.replace("maxBranches:1", "maxBranches:2"), [], { vm }),
          yield* engine.expandPrefix(source, [0], { vm }),
        ] as const
      }).pipe(Effect.provide(ForkCheckNodeLayer))
    )
    expect(expansion.nodes).toMatchObject([{ kind: "async", maxAsyncBranches: 1, childrenCount: 1 }, { kind: "pass" }])
    expect(inspection.data.spine[0]).toMatchObject({ kind: "async", maxAsyncBranches: 1 })
    expect(inspection.data.terminal.kind).toBe("pass")
    expect(child.bounds).toMatchObject([{ name: "maxAsyncBranches", limit: 1 }])
    expect(inspection.bounds).toEqual(child.bounds)
    expect(full.nodes[0]?.maxAsyncBranches).toBeUndefined()
    expect(full.nodes.map((n) => n.kind)).toEqual(["async", "pass", "fail"])
  })

  describe(`${vm} Promise scheduling and replay`, () => {
    it("settled Promise.race is FIFO by default and an adversarial schedule can pick 2", async () => {
      const source = `export default c => {
        c.exploreAsync(async () => await Promise.race([Promise.resolve(1), Promise.resolve(2)]),
          value => value === 1 ? null : "second")
      }`
      const fifo = await checkSource(source, { vm })
      assert.equal(fifo.status, "PASS")
      assert.equal(fifo.metrics.completed, 1)
      const stress = ordered(source, "adversarial")
      const failure = (await checkSource(stress, { vm })).counterexamples[0]
      assert.isDefined(failure)
      assert.deepEqual(Array.from<number>(failure.decisions), [2, 2, 1, 0])
      const event = failure.trace.find((e) => e.kind === "async")
      assert.equal(event?.value, "2")
      assert.deepEqual(event?.schedule, [1, 0])
      for (const model of [stress, source]) {
        assert.deepEqual((await replay(model, failure.decisions, { vm })).counterexamples, [failure])
      }
      await expect(replay(ordered(source, "fifo"), failure.decisions, { vm })).rejects.toThrow(/Invalid async replay/)
      await expect(replay(stress, [2, 2, 0, 0], { vm })).rejects.toThrow(/Invalid replay microtask/)
    })

    for (const order of ["fifo", "adversarial"] as const) {
      it(`${order} keeps inner await lines and UTF-16 columns through replay`, async () => {
        const source = ordered(traceSource, order)
        const result = await checkSource(source, { vm })
        const failure = result.counterexamples[0]
        assert.isDefined(failure)
        const job = failure.trace.find((e) => e.kind === "async")
        assert.isDefined(job)
        assert.deepEqual(
          job.jobLocations?.map((loc) => loc?.line),
          [6, 6, 9, 9, 9]
        )
        assert.equal(job.jobLocations?.[0]?.column, source.split("\n")[5]?.indexOf("await"))
        assert.equal(job.jobIndices?.length, 5)
        if (order === "fifo") {
          assert.deepEqual(Array.from<number>(failure.decisions), [0, 0])
          assert.deepEqual(job.schedule, [])
          assert.include(formatResult(result), "(0 decisions)")
        }
        assert.deepEqual((await replay(source, failure.decisions, { vm })).counterexamples, [failure])
        assert.notInclude(formatResult(result), "job undefined")
      })

      it(`${order} completes NFR and detects RNF, BA and lost deposits only on buggy code`, async () => {
        const bank = findScenario("bank-transfer")
        assert.isDefined(bank)
        for (const fixed of [false, true]) {
          const safe = await checkSource(ordered(cache("NFR", fixed), order), { vm })
          assert.equal(safe.status, "PASS")
          assert.isAbove(safe.metrics.completed, 0)
          for (const model of [cache("RNF", fixed), store(fixed), fixed ? bank.fixed.source : bank.buggy.source]) {
            const source = ordered(model, order)
            const result = await checkSource(source, { vm })
            assert.equal(result.status, fixed ? "PASS" : "COUNTEREXAMPLE")
            const [failure] = result.counterexamples
            if (failure) assert.deepEqual((await replay(source, failure.decisions, { vm })).counterexamples, [failure])
          }
        }
      })
    }

    it("repeats watched clock, Date and random draws with default and custom settings", async () => {
      for (const options of [{ vm }, { vm, nowMs: -123, seed: 42 }]) {
        const [failure] = (await checkSource(replaySource, options)).counterexamples
        assert.isDefined(failure)
        const assertion = failure.trace.find((event) => event.kind === "assert")
        assert.isDefined(assertion?.snapshot)
        assert.deepEqual((await replay(replaySource, failure.decisions, options)).counterexamples, [failure])
        const ms = "nowMs" in options ? options.nowMs : 0
        assert.equal(
          (
            await checkSource(
              `export default c => c.assert(Date.now() === ${ms} && new Date().getTime() === ${ms}, "wrong clock")`,
              options
            )
          ).status,
          "PASS"
        )
      }
    })

    it("inherits a budget over 1024 for a single adversarial region", async () => {
      const result = await checkSource(
        `export default c => c.exploreAsync(async () => {
        async function task() { await null }
        await Promise.all([task(), task(), task(), task()])
      }, () => null, { microtaskOrder: "adversarial" })`,
        { vm, maxBranches: 25000 }
      )
      assert.equal(result.status, "PASS")
      assert.equal(result.metrics.completed, 2520)
    })
  })
}
