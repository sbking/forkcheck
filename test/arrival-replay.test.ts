import { Effect } from "effect"
import { assert, describe, expect, it } from "vitest"

import { checkSource, findScenario, formatResult, replay } from "../src/index.ts"
import { ForkCheckNodeLayer } from "../src/node.ts"
import { ForkCheckEngine } from "../src/services/fork-check-engine.ts"
import type { CheckError } from "../src/services/source-check-engine.ts"

const vms = process.env.FORKCHECK_REQUIRE_RUST === "1" ? (["ts", "rust"] as const) : (["ts"] as const)

const cache = (fixed: boolean) => `export default c => {
  c.exploreAsync(async () => {
    let pending, saved, calls = 0
    async function read() {
      if (saved) return saved
      if (pending) return await pending
      const stale = ++calls === 1
      const request = c.io(stale ? "retired" : "fresh", () => stale ? "old" : "new")
      pending = request
      try {
        const value = await request
        if (!stale) saved = value
        return value
      } finally {
        ${fixed ? "if (pending === request)" : ""} pending = undefined
      }
    }
    const retired = read()
    pending = undefined
    const fresh = read()
    await c.io("read again", () => null)
    const value = await read()
    await Promise.all([retired, fresh])
    return calls === 2 && value === "new"
  }, ok => ok ? null : "duplicate load")
}`

const retry = (fixed: boolean) => `export default c => {
  c.exploreAsync(async () => {
    let paid = false, charges = 0
    async function pay() {
      try {
        await c.io("request", () => {
          if (!paid) throw Error("retry")
        })
      } catch {
        await c.io("retry", () => {
          ${fixed ? "if (!paid)" : ""} charges++
          paid = true
        })
      }
    }
    const request = pay()
    await c.io("original commit", () => { if (!paid) charges++; paid = true })
    await request
    return charges
  }, charges => charges === 1 ? null : "charged twice")
}`

const random = `export default c => {
  const side = c.maybe("side")
  c.stateKey(() => side)
  const first = Math.random()
  let inner
  c.exploreAsync(async () => {
    const winner = await Promise.race([Promise.resolve(1), Promise.resolve(2)])
    const draw = Math.random()
    if (winner === 2) Math.random()
    return [winner, draw]
  }, value => { inner = value; return null }, { microtaskOrder: "adversarial" })
  const last = Math.random()
  c.watch(() => [side, first, inner, last])
  c.assert(false, "draws")
}`

for (const vm of vms) {
  describe(`${vm} arrival and reduction invariants`, () => {
    for (const [name, body, error] of [
      ["fallback site", 'const {c: d} = {c}; d.step("same"); d.step("same"); c.assert(false, "reached")', "reached"],
      [
        "daemon",
        'const daemon = !c.maybe("ordinary"); c.spawn("worker", () => c.waitUntil(() => false), {daemon}); c.join()',
        "Deadlock",
      ],
      [
        "random cursor",
        'if(c.maybe("consume")) Math.random(); c.step("join"); c.assert(Math.random() > 0.5, "draw")',
        "draw",
      ],
    ] as const) {
      it(`preserves failure at ${name}`, async () => {
        const source = `export default c => { c.stateKey(() => 0); ${body} }`
        const result = await checkSource(source, { vm })
        assert.equal(result.vm, vm)
        const witness = result.counterexamples[0]
        assert.isDefined(witness)
        assert.include(witness.message, error)
        assert.deepEqual((await replay(source, witness.decisions, { vm })).counterexamples, [witness])
      })
    }

    it("rejects invalid state keys, verdicts and nested API calls", async () => {
      for (const [body, pattern] of [
        ["c.stateKey(1)", /expects a function/],
        ["c.stateKey(() => 1); c.stateKey(() => 2)", /only be registered once/],
        ['c.io("no", () => 1)', /inside exploreAsync/],
        ["c.exploreAsync(async () => 1, () => {})", /string or null/],
      ] as const) {
        await expect(checkSource(`export default c => { ${body} }`, { vm })).rejects.toThrow(pattern)
      }
      for (const call of ['choose("x", [1,2])', 'step("x")', "watch(() => 1)", 'assert(false,"x")']) {
        await expect(
          checkSource(`export default c => c.exploreAsync(async () => { await null; c.${call} }, () => null)`, { vm })
        ).rejects.toThrow(/Only check.io/)
      }
    })

    for (const [id, model, schedules] of [
      ["bank-transfer", (fixed: boolean) => findScenario("bank-transfer")![fixed ? "fixed" : "buggy"].source, 2],
      ["singleflight-cache", cache, 6],
      ["retry-ledger", retry, 3],
    ] as const) {
      it(`explores and replays ${id} arrivals`, async () => {
        const source = model(false)
        const failed = await checkSource(source, { vm })
        assert.equal(failed.microtaskOrder, "fifo")
        const witness = failed.counterexamples[0]
        assert.isDefined(witness)
        const event = witness.trace.find((e) => e.kind === "async")
        assert.equal(event?.microtaskOrder, "fifo")
        assert.isAtLeast(event?.taskLabels?.filter(Boolean).length ?? 0, 2)
        assert.include(formatResult(failed), "I/O arrived")
        const repeated = await replay(source, witness.decisions, { vm })
        assert.deepEqual(repeated.counterexamples, [witness])
        assert.equal(repeated.metrics.continuationsResumed, 0)
        const safe = await checkSource(model(true), { vm })
        assert.equal(safe.status, "PASS")
        assert.equal(safe.metrics.completed, schedules)
      })
    }

    it("isolates inner draws and continues at the selected cursor on every replay", async () => {
      const result = await checkSource(random, { vm, findAll: true })
      assert.lengthOf(result.counterexamples, 8)
      for (const witness of result.counterexamples) {
        const draws = witness.trace.find((e) => e.kind === "assert")?.snapshot?.canonical ?? ""
        assert.include(draws, "0.8833108082136426")
        assert.include(draws, "0.43152799704850997")
        assert.include(draws, witness.branchPath[1]! < 2 ? "0.026433771592597743" : "0.9708819781538285")
        assert.deepEqual((await replay(random, witness.decisions, { vm })).counterexamples, [witness])
      }
    })

    for (const offlineFirst of [true, false]) {
      it(`keeps successful siblings when ${offlineFirst ? "offline" : "success"} registers first`, async () => {
        const tasks = ['c.io("offline", () => { throw Error("offline") })', 'c.io("success", () => 1)']
        if (!offlineFirst) tasks.reverse()
        const source = `export default c => {
          try {
            c.exploreAsync(async () => Promise.race([${tasks.join(", ")}]), () => "unexpected success")
          } catch (e) { if (e.message !== "offline") throw e }
        }`
        const run = await checkSource(source, { vm, findAll: true })
        assert.equal(run.status, "COUNTEREXAMPLE")
        assert.equal(run.metrics.completed, 1)
        assert.lengthOf(run.counterexamples, 1)
        const [failure] = run.counterexamples
        assert.isDefined(failure)
        assert.equal(failure.message, "unexpected success")
        assert.deepEqual(failure.branchPath.map(Number), [offlineFirst ? 1 : 0])
        assert.include(formatResult(run), "(1 decision)")
        assert.deepEqual((await replay(source, failure.decisions, { vm })).counterexamples, [failure])

        // Make the caught path observable as a witness, including its post-rejection random cursor.
        const caught = source
          .replace('throw Error("offline")', 'Math.random(); throw Error("offline")')
          .replace("throw e }", 'throw e; const n = Math.random(); c.watch(() => n); c.assert(false, "caught") }')
        const both = await checkSource(caught, { vm, findAll: true })
        assert.lengthOf(both.counterexamples, 2)
        const rejected = both.counterexamples[offlineFirst ? 0 : 1]
        assert.isDefined(rejected)
        assert.equal(rejected.message, "caught")
        assert.equal(rejected.trace.find((e) => e.kind === "async")?.rejected, true)
        assert.include(
          rejected.trace.find((e) => e.kind === "assert")?.snapshot?.canonical ?? "",
          "0.43152799704850997"
        )
        assert.deepEqual((await replay(caught, rejected.decisions, { vm })).counterexamples, [rejected])
      })
    }

    it("observes mutations to a thrown object in the same schedule as its I/O callbacks", async () => {
      const source = `export default c => {
        try {
          c.exploreAsync(async () => {
            const a = { x: 0 }
            c.io("one", () => a.x = 1)
            c.io("two", () => a.x = 2)
            throw a
          }, () => null)
        } catch (e) { c.assert(e.x !== 2, "bug") }
      }`
      const run = await checkSource(source, { vm, findAll: true })
      assert.equal(run.status, "COUNTEREXAMPLE")
      assert.equal(run.metrics.completed, 1)
      assert.lengthOf(run.counterexamples, 1)
      const [failure] = run.counterexamples
      assert.isDefined(failure)
      assert.equal(failure.message, "bug")
      assert.deepEqual(failure.branchPath.map(Number), [0])
      assert.deepEqual((await replay(source, failure.decisions, { vm })).counterexamples, [failure])
    })

    it("refuses malformed scheduler input even inside a model catch", async () => {
      for (const [args, error] of [
        ["null, () => null", /expects a function/],
        ['async () => 1, () => null, { microtaskOrder: "random" }', /order must be fifo or adversarial/],
      ] as const) {
        const source = `export default c => { try { c.exploreAsync(${args}) } catch {} }`
        await expect(checkSource(source, { vm })).rejects.toThrow(error)
      }
    })

    it("keeps a model exception catchable even when its message matches the scheduler", async () => {
      for (const prefix of ["", "async"]) {
        const source = `export default c => {
          try {
            c.exploreAsync(${prefix} () => { throw Error("did not settle") }, () => null)
          } catch (e) { c.assert(false, e.message) }
        }`
        const result = await checkSource(source, { vm })
        assert.equal(result.counterexamples[0]?.message, "did not settle")
        assert.deepEqual((await replay(source, [0, 0], { vm })).counterexamples, result.counterexamples)
      }
    })

    for (const unsettledFirst of [true, false]) {
      it(`propagates an unsettled ${unsettledFirst ? "first" : "second"} schedule past a guest catch`, async () => {
        const tasks = ['c.io("a", () => 0)', 'c.io("b", () => 1)']
        if (!unsettledFirst) tasks.reverse()
        const source = `export default c => {
          try {
            c.exploreAsync(async () => {
              const v = await Promise.race([${tasks.join(", ")}])
              if (!v) await new Promise(() => {})
              return 1
            }, () => "bug")
          } catch {}
        }`
        await expect(checkSource(source, { vm })).rejects.toThrow(/did not settle/)
        const pick = unsettledFirst ? 1 : 0
        const settled = await replay(source, [pick, 2, pick + 1, pick], { vm })
        assert.equal(settled.counterexamples[0]?.message, "bug")
        await expect(replay(source, [1 - pick, 2, 2 - pick, 1 - pick], { vm })).rejects.toThrow(/did not settle/)
        const queued = source
          .replace("try {", 'if (!c.maybe("run")) return; try {')
          .replace("catch {}", 'catch (e) { e.message = "edited"; c.maybe("recovery") }')
        await expect(checkSource(queued, { vm })).rejects.toThrow(/did not settle/)
      })
    }

    const caughtAssertion = 'export default c => { try { c.assert(false, "bug") } catch { c.maybe("recovery") } }'
    const caughtChoice = 'export default c => { try { c.maybe("a") } catch { c.choose("recovery", [0, 1, 2]) } }'
    const caughtSchedule = `export default c => {
      c.spawn("a", () => {})
      c.spawn("b", () => {})
      try { c.join() } catch { c.choose("recovery", [0, 1, 2]) }
    }`
    const caughtAsync = `export default c => {
      try {
        c.exploreAsync(async () => Promise.race([c.io("a", () => 1), c.io("b", () => 2)]), () => null)
      } catch { c.maybe("recovery") }
    }`

    it("ends caught failures once and refuses invalid replay decisions before recovery", async () => {
      const run = await checkSource(caughtAssertion, { vm, findAll: true })
      assert.equal(run.status, "COUNTEREXAMPLE")
      assert.equal(run.metrics.completed, 0)
      assert.equal(run.metrics.choiceForks, 0)
      assert.equal(run.counterexamples[0]?.message, "bug")
      assert.deepEqual((await replay(caughtAssertion, [], { vm })).counterexamples, run.counterexamples)
      await expect(replay(caughtAssertion, [0], { vm })).rejects.toThrow(/expected replay length/)
      await expect(replay(caughtChoice, [2], { vm })).rejects.toThrow(/Invalid replay decision/)
      await expect(replay(caughtSchedule, [2], { vm })).rejects.toThrow(/Invalid replay decision/)
      await expect(replay(caughtAsync, [0], { vm })).rejects.toThrow(/Invalid async replay/)
      await expect(replay(caughtAsync, [2, 2, 3, 2], { vm })).rejects.toThrow(/Invalid replay microtask/)
      for (const bad of [-1, 0.5])
        await expect(replay(caughtChoice, [bad], { vm })).rejects.toThrow(/Invalid branch path/)
    })

    for (const op of ["inspectPath", "expandPrefix", "probePrefix"] as const) {
      it(`${op} cannot recover from invalid paths or scheduler failures`, async () => {
        const run = (source: string, path: number[], maxBranches = 10) =>
          Effect.runPromise(
            ForkCheckEngine.use((engine): Effect.Effect<unknown, CheckError> =>
              engine[op](source, path, { vm, maxBranches })
            ).pipe(Effect.provide(ForkCheckNodeLayer))
          )
        await expect(run(caughtAssertion, [0])).rejects.toThrow(/Surplus branch index/)
        await expect(run(caughtChoice, [2])).rejects.toThrow(/Unavailable choice index 2/)
        await expect(run(caughtChoice, [0, 1])).rejects.toThrow(/Surplus branch index/)
        await expect(run(caughtSchedule, [2])).rejects.toThrow(/Unavailable schedule index 2/)
        await expect(run(caughtAsync, [1], 1)).rejects.toThrow(/Unavailable async index 1/)
        await expect(run(caughtAssertion.replace('c.assert(false, "bug")', "c.assume(false)"), [0])).rejects.toThrow(
          /Surplus branch index/
        )
        for (const bad of [-1, 0.5]) await expect(run(caughtChoice, [bad])).rejects.toThrow(/Invalid branch path/)
        const unsettled =
          "export default c => { try { c.exploreAsync(async () => new Promise(() => {}), () => null) } catch {} }"
        await expect(run(unsettled, [])).rejects.toThrow(/did not settle/)
        const result = await run(caughtAssertion, [])
        if (op === "inspectPath")
          expect(result).toMatchObject({ data: { terminal: { kind: "fail", message: "bug" }, spine: [] } })
        if (op === "expandPrefix") expect(result).toMatchObject({ nodes: [{ kind: "fail", message: "bug" }] })
        if (op === "probePrefix") expect(result).toMatchObject({ status: "COUNTEREXAMPLE" })
      })

      it(`${op} rejects unavailable and surplus branch indices`, async () => {
        const source = `export default c => c.exploreAsync(
          async () => Promise.race([c.io("a", () => 1), c.io("b", () => 2)]), () => null)`
        const run = (path: number[], maxBranches: number) =>
          Effect.runPromise(
            ForkCheckEngine.use((engine): Effect.Effect<unknown, CheckError> =>
              engine[op](source, path, { vm, maxBranches })
            ).pipe(Effect.provide(ForkCheckNodeLayer))
          )
        await expect(run([500], 2)).rejects.toThrow(/Unavailable async index 500/)
        await expect(run([1], 1)).rejects.toThrow(/Unavailable async index 1/)
        await expect(run([0, 0], 2)).rejects.toThrow(/Surplus branch index/)
      })
    }

    it("charges async cutoffs to their prefix and refuses unavailable inspection ordinals", async () => {
      const source = `export default c => {
        if (!c.maybe("run")) return
        c.exploreAsync(async () => Promise.all([c.io("a", () => 1), c.io("b", () => 2)]), () => null, {maxBranches: 1})
      }`
      const result = await checkSource(source, { vm })
      assert.equal(result.status, "TRUNCATED")
      assert.equal(result.prefixStats[""]?.trunc, 1)
      assert.equal(result.prefixStats["1"]?.trunc, 1)
      assert.equal(result.prefixStats["0"]?.trunc, 0)
      const inspect = ForkCheckEngine.use((engine) => engine.inspectPath(source, [1, 500], { vm })).pipe(
        Effect.provide(ForkCheckNodeLayer)
      )
      await expect(Effect.runPromise(inspect)).rejects.toThrow(/Unavailable async index 500/)
    })
  })
}

for (const combinator of ["race", "all", "any"] as const) {
  for (const microtaskOrder of ["fifo", "adversarial"] as const) {
    it(`replays every ${microtaskOrder} Promise.${combinator} loser job across VMs`, async () => {
      const source = `export default c => {
        try {
          c.exploreAsync(async () => {
            const a = c.io("a", () => { ${combinator === "all" ? 'throw Error("offline")' : "return 1"} })
            const b = c.io("b", () => 2)
            const group = Promise.${combinator}([a, b])
            b.then(() => {})
            return await group
          }, value => "value " + value)
        } catch (e) { c.assert(false, e.message) }
      }`
      const expected = microtaskOrder === "fifo" ? 2 : combinator === "all" ? 4 : 5
      for (const vm of vms) {
        const run = await checkSource(source, { vm, microtaskOrder, findAll: true })
        assert.equal(run.metrics.branches, expected)
        assert.equal(run.truncated, false)
        assert.lengthOf(run.counterexamples, expected)
        for (const [ordinal, failure] of run.counterexamples.entries()) {
          assert.deepEqual(failure.branchPath.map(Number), [ordinal])
          const job = failure.trace.find((e) => e.kind === "async")
          assert.lengthOf(job?.jobIndices ?? [], 6)
          const first = job?.schedule[0] === 0
          assert.equal(failure.message, combinator === "all" ? "offline" : first ? "value 1" : "value 2")
          const other = vms.find((candidate) => candidate !== vm) ?? vm
          const repeated = await replay(source, failure.decisions, { vm: other, microtaskOrder })
          assert.deepEqual(repeated.counterexamples, [failure])
        }
      }
    })
  }
}
