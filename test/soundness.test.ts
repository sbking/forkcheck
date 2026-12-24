import { Effect } from "effect"
import { assert, describe, expect, it } from "vitest"

import { checkSource, replay } from "../src/index.ts"
import { ForkCheckNodeLayer } from "../src/node.ts"
import { ForkCheckEngine } from "../src/services/fork-check-engine.ts"
import { compareActorSchedules } from "./actor-oracle.ts"

const vms = process.env.FORKCHECK_REQUIRE_RUST === "1" ? (["ts", "rust"] as const) : (["ts"] as const)
const model = (body: string) => `export default c => { ${body} }`
const failed = model('try { c.assert(false, "bug") } finally { return }')
const scan = model(`
  let go = false
  c.stateKey(() => go)
  c.spawn("a", () => {
    c.waitUntil(() => go && c.maybe("wake"))
    c.assert(false, "awake")
  }, { daemon: true })
  c.spawn("b", () => c.waitUntil(() => { c.step("poll"); return false }), { daemon: true })
  c.join()
  go = true
`)
const parked = model(`
  let go = false
  c.stateKey(() => go)
  c.spawn("a", () => {
    c.waitUntil(() => go && Math.random() < 0.5)
    c.assert(false, "awake")
  }, { daemon: true })
  c.spawn("b", () => c.waitUntil(() => go && Math.random() < 0.1), { daemon: true })
  c.join()
  go = true
  c.step("kick")
`)
const conversion = model(`
  let n = 0
  try { n = Number({ valueOf() { return c.maybe("pick") ? 1 : 0 } }) } catch {}
  c.assert(n === 0, "one")
`)
const deadlock = model(`
  let go = false
  c.stateKey(() => go)
  c.spawn("a", () => c.waitUntil(() => go && !c.maybe("sleep")))
  c.spawn("b", () => {
    go = true
    c.waitUntil(() => { c.step("poll"); return false })
  }, { daemon: true })
`)

for (const vm of vms) {
  describe(`branch soundness on ${vm}`, () => {
    it(
      "matches ordinary JS on every generated schedule with and without reduction",
      () => compareActorSchedules(vm),
      20000
    )

    for (const strategy of ["bfs", "dfs", "hybrid"] as const) {
      it(`${strategy} preserves parked queue order across a random predicate scan`, async () => {
        const run = await checkSource(parked, { vm, strategy })
        expect(run.counterexamples).toMatchObject([{ message: "awake", decisions: [1] }])
        assert.deepEqual((await replay(parked, [1], { vm })).counterexamples, run.counterexamples)
      })

      for (const sibling of [false, true]) {
        it(`${strategy} reports a watcher with a throwing message getter (sibling=${sibling})`, async () => {
          const source = model(`
            ${sibling ? 'if (!c.maybe("fail")) return' : ""}
            c.watch(() => {
              const e = new Error()
              Object.defineProperty(e, "message", { get() { throw 1 } })
              throw e
            })
            c.assert(false, "bug")
          `)
          await expect(checkSource(source, { vm, strategy })).rejects.toThrow(/Unable to record assertion failure/)
        })
      }

      it(`${strategy} cannot swallow an unsupported choice capture in valueOf`, async () => {
        const run = checkSource(conversion, { vm, strategy })
        if (vm === "rust") {
          await expect(run).rejects.toThrow(/cannot cross a native call boundary/)
        } else {
          const result = await run
          expect(result.counterexamples).toMatchObject([{ message: "one", decisions: [1] }])
          assert.deepEqual((await replay(conversion, [1], { vm })).counterexamples, result.counterexamples)
        }
      })

      for (const [source, message] of [
        [scan, "awake"],
        [deadlock, "Deadlock"],
      ] as const) {
        it(`${strategy} preserves ${message} across a second predicate's checkpoint`, async () => {
          const run = await checkSource(source, { vm, strategy })
          const [failure] = run.counterexamples
          assert.isDefined(failure)
          assert.include(failure.message, message)
          assert.deepEqual((await replay(source, failure.decisions, { vm })).counterexamples, [failure])
        })
      }
    }

    const maker = (rest: string, writer = "shared[0].n = 1; wrote = true") =>
      model(`
        const shared = []
        let wrote = false
        c.spawn("maker", () => { const mine = { n: 0 }; shared.push(mine); ${rest} })
        c.spawn("writer", () => { c.waitUntil(() => shared.length === 1); ${writer} })
        c.join()
      `)

    it("fails when another actor changes an object its maker still holds", async () => {
      const source = maker('c.waitUntil(() => wrote); c.assert(mine.n === 0, "the write was seen")')
      const run = await checkSource(source, { vm })
      expect(run.counterexamples).toMatchObject([{ message: "the write was seen" }])
      const [found] = run.counterexamples
      assert.deepEqual((await replay(source, found?.decisions ?? [], { vm })).counterexamples, run.counterexamples)
    })

    for (const [name, source] of [
      ["wait on its own object", maker("c.waitUntil(() => mine.n === 1)")],
      ["recognise its own object after a pause", maker('c.yield(); c.assert(mine === shared[0], "split")')],
      [
        "see a write made through the shared reference",
        maker('c.waitUntil(() => shared[0].n === 1); c.assert(mine.n === 1, "stale")'),
      ],
      [
        "wait for a variable its child changes",
        model(`
        c.spawn("parent", () => {
          let done = false
          c.spawn("child", () => { c.yield(); done = true })
          c.waitUntil(() => done)
        })
      `),
      ],
    ] as const) {
      it(`lets an actor ${name}`, async () => {
        expect((await checkSource(source, { vm })).status).toBe("PASS")
      })
    }

    for (const strategy of ["bfs", "dfs", "hybrid"] as const) {
      it(`${strategy} keeps a paused actor's objects apart between branches`, async () => {
        const run = await checkSource(
          model(`
          const shared = []
          c.spawn("maker", () => {
            const mine = { n: 0 }
            let local = 0
            shared.push(() => { local++; mine.n++ })
            c.yield()
            if (c.maybe("first")) shared[0]()
            c.yield()
            if (c.maybe("second")) shared[0]()
            c.assert(false, local + "," + mine.n)
          })
          c.spawn("other", () => { c.yield(); c.yield() })
        `),
          { vm, strategy, findAll: true, maxCounterexamples: 1000 }
        )
        for (const { message, trace } of run.counterexamples) {
          const calls = trace.filter((event) => event.kind === "choice" && event.index === 1).length
          expect(message).toBe(`${calls},${calls}`)
        }
        expect(new Set(run.counterexamples.map(({ message }) => message))).toEqual(new Set(["0,0", "1,1", "2,2"]))
      })
    }

    it("rejects a forged Promise without reading its tag getter", async () => {
      const source = model(`
        const fake = Object.create(Promise.prototype)
        Object.defineProperty(fake, Symbol.toStringTag, { get() { throw Error("read tag") } })
        c.exploreAsync(() => fake, () => null)
      `)
      await expect(checkSource(source, { vm })).rejects.toThrow(/must return a Promise/)
    })

    it("reports a watcher whose thrown value cannot be coerced to a string", async () => {
      const source = model(`
        c.watch(() => { throw { toString() { throw 1 } } })
        try { c.assert(false, "bug") } catch {} finally { return }
      `)
      await expect(checkSource(source, { vm })).rejects.toThrow(/Unable to record assertion failure/)
    })

    it("guards captures when scheduling and suspending actors inside a conversion", async () => {
      for (const body of [
        'c.spawn("a", () => {}); c.spawn("b", () => {}); try { Number({ valueOf() { c.join() } }) } catch {}',
        'c.spawn("a", () => { try { Number({ valueOf() { c.yield() } }) } catch {} })',
      ]) {
        const run = checkSource(model(body), { vm })
        if (vm === "rust") await expect(run).rejects.toThrow(/cannot cross a native call boundary/)
        else assert.equal((await run).status, "PASS")
      }
    })

    it("leaves ordinary throws after a resumed choice catchable", async () => {
      const source = model(`
        const token = {}
        try { if (c.maybe("throw")) throw token }
        catch (e) { c.assert(e === token, "lost identity") }
      `)
      const result = await checkSource(source, { vm })
      assert.equal(result.status, "PASS")
      assert.equal(result.metrics.completed, 2)
    })

    it("excludes provisional projection and verdict callbacks from automatic reduction", async () => {
      const source = model(`
        c.stateKey(() => { c.step("reading"); return 0 })
        c.exploreAsync(async () => Promise.race([c.io("a", () => 0), c.io("b", () => 1)]),
          n => { c.step("checking"); return n ? "lost" : null })
      `)
      const result = await checkSource(source, { vm })
      assert.equal(result.counterexamples[0]?.message, "lost")
    })

    for (const action of ["c.assume(false)", "c.prune()"]) {
      it(`a finally return cannot revive ${action}`, async () => {
        const run = await checkSource(model(`try { ${action} } finally { return }`), { vm, recordTree: true })
        assert.equal(run.status, "VACUOUS")
        assert.equal(run.metrics.completed, 0)
        assert.equal(run.metrics.assumptionsPruned, 1)
        assert.deepEqual(
          run.tree?.map((n) => n.kind),
          ["root", "pruned"]
        )
      })
    }

    it("records a suppressed assertion exactly once in every driver", async () => {
      const run = await checkSource(failed, { vm, recordTree: true, findAll: true })
      assert.equal(run.status, "COUNTEREXAMPLE")
      assert.equal(run.metrics.completed, 0)
      assert.deepEqual(
        run.tree?.map((n) => n.kind),
        ["root", "fail"]
      )
      expect(run.prefixStats[""]).toMatchObject({ pass: 0, fail: 1, pruned: 0 })
      const replayed = await replay(failed, [], { vm })
      assert.deepEqual(replayed.counterexamples, run.counterexamples)
      assert.equal(replayed.metrics.completed, 0)
      const [inspect, expand, probe] = await Effect.runPromise(
        ForkCheckEngine.use((engine) =>
          Effect.all([
            engine.inspectPath(failed, [], { vm }),
            engine.expandPrefix(failed, [], { vm }),
            engine.probePrefix(failed, [], { vm }),
          ])
        ).pipe(Effect.provide(ForkCheckNodeLayer))
      )
      expect(inspect.data.terminal).toMatchObject({ kind: "fail", message: "bug" })
      expect(expand.nodes).toMatchObject([{ kind: "fail", message: "bug" }])
      expect(probe).toMatchObject({ status: "COUNTEREXAMPLE", metrics: { completed: 0 } })
    })

    it("keeps manual and automatic duplicate prunes terminal", async () => {
      for (const body of [
        "c.dedup(0); try { c.dedup(0) } finally { return }",
        'c.stateKey(() => 0); try { for(let i=0;i<2;i++) c.step("repeat") } finally { return }',
      ]) {
        const result = await checkSource(model(body), { vm })
        assert.equal(result.metrics.completed, 0)
        assert.equal(result.metrics.dedupPruned, 1)
        assert.equal(result.metrics.assumptionsPruned, 0)
      }
    })

    it("cannot fork or replace a recorded failure from cleanup, even in an actor", async () => {
      for (const body of [
        'try { c.assert(false, "bug") } finally { c.maybe("after") }',
        'c.spawn("a", () => { try { c.assert(false, "bug") } finally { return } }); c.join(); c.maybe("after")',
        'try { c.assert(false, "bug") } finally { c.prune() }',
      ]) {
        const result = await checkSource(model(body), { vm, findAll: true })
        assert.equal(result.metrics.completed, 0)
        assert.equal(result.metrics.assumptionsPruned, 0)
        assert.equal(result.metrics.choiceForks, 0)
        expect(result.counterexamples).toMatchObject([{ message: "bug", decisions: [], trace: [{ kind: "assert" }] }])
      }
    })

    it("does not resume truncated decisions from a finally block", async () => {
      const result = await checkSource(model('c.maybe("a"); try { c.maybe("b") } finally { return }'), {
        vm,
        maxDepth: 1,
      })
      assert.equal(result.status, "TRUNCATED")
      assert.equal(result.metrics.completed, 0)
    })

    for (const verdict of ['async () => "bug"', "() => 1", "() => ({})", "() => undefined"]) {
      it(`rejects a caught invalid verdict ${verdict}`, async () => {
        const source = model(`try { c.exploreAsync(async () => 1, ${verdict}) } catch {} finally { return }`)
        await expect(checkSource(source, { vm })).rejects.toThrow(/string or null/)
        await expect(replay(source, [0, 0], { vm })).rejects.toThrow(/string or null/)
      })
    }

    for (const call of [
      'assert(false, "bug")',
      'maybe("fork")',
      'step("step")',
      'choose("pick", [1])',
      'spawn("a", () => {})',
      "join()",
      "assume(false)",
      "prune()",
      "stateKey(() => 1)",
      "dedup(1)",
      "waitUntil(() => true)",
      "yield()",
      "locals({})",
      "watch(() => 1)",
      "exploreAsync(async () => 1, () => null)",
    ]) {
      it(`cannot swallow ${call} in async work`, async () => {
        for (const body of [`c.${call}`, `try { c.${call} } catch {}`]) {
          const source = model(`try { c.exploreAsync(async () => { await null; ${body} }, () => null) } catch {}`)
          await expect(checkSource(source, { vm })).rejects.toThrow(/Only check.io/)
        }
      })
    }

    for (const [call, error] of [
      ["c.maybe(0)", /label/],
      ['c.choose("a", [])', /at least one/],
      ["c.spawn(1, () => {})", /actor/],
      ['c.spawn("a", 0)', /body/],
      ['c.spawn("a", () => {}, {daemon: 1})', /daemon/],
      ["c.watch(1)", /watch/],
      ["c.waitUntil(1)", /waitUntil/],
      ["c.yield()", /yield/],
      ["c.locals({})", /locals/],
      ["c.stateKey(1)", /function/],
      ['c.stateKey(() => () => 1); c.step("x")', /acyclic/],
      ["c.dedup({ get self() { return this } })", /acyclic/],
      ["c.dedup(new Date())", /plain data/],
      ['c.io("test", () => 1)', /inside exploreAsync/],
      ['c.exploreAsync(async () => c.io("", () => 1), () => null)', /nonempty/],
      ["c.exploreAsync(async () => 1, null)", /verdict/],
      ["c.exploreAsync(async () => 1, () => null, null)", /options/],
      ["c.exploreAsync(() => Object.create(Promise.prototype), () => null)", /must return a Promise/],
      ["c.exploreAsync(() => 1, () => null)", /Promise/],
      ["c.exploreAsync(() => ({ then() {} }), () => null)", /Promise/],
      ["c.exploreAsync(async () => 1, () => null, {maxBranches: null})", /maxBranches/],
      ['c.spawn("a", () => { try { c.join() } catch {} }); c.join()', /top-level/],
    ] as const) {
      it(`cannot suppress invalid call ${call}`, async () => {
        const source = model(`try { ${call} } catch {} finally { return }`)
        await expect(checkSource(source, { vm })).rejects.toThrow(error)
      })
    }

    for (const [name, open, flip] of [
      ["a destructured parameter", "export default ({ stateKey, maybe }) => {", "maybe"],
      ["a renamed parameter", "export default ({ stateKey, maybe: coin }) => {", "coin"],
      ["a destructured local", "export default c => { const { stateKey, maybe } = c", "maybe"],
      ["a method alias", "export default c => { const { stateKey } = c, coin = c.maybe", "coin"],
      ["a let alias", "export default c => { let d = c; const { stateKey } = c", "d.maybe"],
      ["an optional call", "export default c => { const { stateKey } = c", "c?.maybe"],
    ] as const) {
      it(`merges states at calls through ${name}`, async () => {
        const source = `${open}
          let phase = 0
          stateKey(() => phase)
          while (true) { if (${flip}("advance")) phase = (phase + 1) % 3 }
        }`
        const result = await checkSource(source, { vm })
        assert.equal(result.status, "PASS")
        assert.equal(result.metrics.statesVisited, 3)
      })
    }

    for (const [name, body] of [
      ["a direct call", "c.assert = mine; c.assert(true)"],
      ["an alias", "c.assert = mine; const verify = c.assert; verify(true)"],
      ["a destructured name", "c.assert = mine; const { assert } = c; assert(true)"],
      ["a renamed name", "c.assert = mine; const { assert: verify } = c; verify(true)"],
      ["an alias of the object", "const d = c; d.assert = mine; c.assert(true)"],
      ["a helper that replaces it", "replace(c, mine); const { assert } = c; assert(true)"],
      ["a changed copy", "c = { ...c, assert: mine }; c.assert(true)"],
      ["an alias from a changed copy", "c = { ...c, assert: mine }; const verify = c.assert; verify(true)"],
      ["a name from a changed copy", "c = { ...c, assert: mine }; const { assert } = c; assert(true)"],
      ["an object with nothing else", "c = { assert: mine }; const { assert } = c; assert(true); c.assert(true)"],
    ] as const) {
      it(`calls the model's own method through ${name}`, async () => {
        const source = `const replace = (api, assert) => Object.assign(api, { assert })
          export default c => {
            const original = { ...c }
            let called = false
            const mine = () => { called = true }
            ${body}
            original.assert(!called, "called")
          }`
        const result = await checkSource(source, { vm })
        expect(result.counterexamples).toMatchObject([{ message: "called" }])
      })
    }

    for (const [operation, error] of [
      ['Symbol("lease")', /Symbol is not callable/],
      ["Symbol.for('a')", /Symbol\.for is not a function/],
      ["JSON.rawJSON('1')", /JSON\.rawJSON is not a function/],
      ["JSON.isRawJSON(1)", /JSON\.isRawJSON is not a function/],
      ["Object.setPrototypeOf({}, null)", /Object\.setPrototypeOf is not a function/],
      ["URL.revokeObjectURL('a')", /URL\.revokeObjectURL is not a function/],
      ["'a'.concat(() => 1)", /expects argument 1 to be a data value/],
      ["-(() => 1)", /require data values/],
      ["(() => 1) + 1", /require data values/],
      ["JSON.stringify(Promise.resolve(1))", /un-awaited Promise/],
      ["({ ...Promise.resolve(1) })", /un-awaited Promise/],
      ["Array.from(5)", /Array\.from expects/],
      ["Uint8Array.form([1])", /Uint8Array\.form is not a function/],
      ["Object.assign(1, {})", /Object\.assign expects/],
      ["[{ a: 1 }, 2].sort()", /without a comparator/],
      ["new WeakSet().add(Symbol.iterator)", /held weakly/],
      ["Object.defineProperty([1], '0', { value: 1, enumerable: false })", /share their attributes/],
      ["const a = {}; Object.assign(a, { a })", /circular value/],
    ] as const) {
      it(`stops at ${operation}, which only the VM refuses`, async () => {
        await expect(checkSource(model(`c.maybe("x"); ${operation}`), { vm })).rejects.toThrow(error)
      })
    }

    for (const mistake of [
      "const lease = {}; lease.release()",
      "const lease = { Symbol: {} }; lease.Symbol.for('a')",
      "class Lease {}; Lease.release()",
      "const rows = Promise.resolve([1]); rows.map((row) => row)",
      "Object.assign(null, {})",
      "Array.from(null)",
      "new WeakSet().add(1)",
      "'a'.repeat(-1)",
      "1n + 1",
      "JSON.parse('{')",
      "throw new TypeError('Currency is not supported')",
      "throw new TypeError('The order contains a circular value')",
    ]) {
      it(`reports ${mistake} as a counterexample`, async () => {
        const result = await checkSource(model(`c.maybe("x"); ${mistake}`), { vm })
        expect(result.counterexamples).toMatchObject([{ exception: true }])
      })
    }

    it("reports a variable read before its declaration as a counterexample", async () => {
      const result = await checkSource(model('c.maybe("x"); const read = () => b; read(); const b = 1'), { vm })
      expect(result.counterexamples[0]?.message).toContain("Cannot access 'b' before initialization")
    })

    it("keeps states apart when the model's own spawn runs a body twice", async () => {
      const source = model(`
        let n = 0
        c.stateKey(() => n)
        const original = { ...c }
        c.spawn = (name, body) => { original.spawn(name + 1, body); original.spawn(name + 2, body) }
        c.spawn("a", () => { const before = n; c.yield("read"); n = before + 1 })
        c.join()
        c.assert(false, "n=" + n)
      `)
      const result = await checkSource(source, { vm, findAll: true })
      assert.sameMembers([...new Set(result.counterexamples.map(({ message }) => message))], ["n=1", "n=2"])
    })

    for (const parameter of ["c", "{ step }"]) {
      it(`never merges two callers of a helper outside the model that takes ${parameter}`, async () => {
        const source = `const helper = (${parameter}) => ${parameter === "c" ? "c.step" : "step"}("same")
          export default c => {
            c.stateKey(() => 0)
            helper(c)
            helper(c)
            c.assert(false, "reached")
          }`
        const result = await checkSource(source, { vm })
        expect(result.counterexamples).toMatchObject([{ message: "reached" }])
      })
    }

    it("keeps actors apart when they pause through a destructured yield", async () => {
      const source = `export default ({ stateKey, spawn, yield: pause, join, assert }) => {
        let n = 0
        stateKey(() => n)
        for (const actor of ["A", "B"]) spawn(actor, () => { const before = n; pause("read", { before }); n = before + 1 })
        join()
        assert(n === 2, "lost")
      }`
      const result = await checkSource(source, { vm })
      const [failure] = result.counterexamples
      assert.equal(failure?.message, "lost")
      assert.deepEqual((await replay(source, failure?.decisions ?? [], { vm })).counterexamples, result.counterexamples)
      assert.isTrue(failure?.trace.every((event) => (event.line ?? 0) > 0))
    })

    it("keeps a failure when a terminal watcher tries to re-enter the API", async () => {
      const source = model('c.watch(() => c.maybe("after")); c.assert(false, "bug")')
      const result = await checkSource(source, { vm, findAll: true })
      expect(result.counterexamples).toMatchObject([{ message: "bug", decisions: [] }])
      assert.equal(result.metrics.choiceForks, 0)
      assert.equal(result.metrics.completed, 0)
    })

    it("retains an invalid API call caught in one competing arrival", async () => {
      const source = model(`
        try {
          c.exploreAsync(async () => {
            let first = true
            await Promise.all([c.io("one", () => { first = false }), c.io("two", () => {
              if (first) { try { c.step("forbidden") } catch {} }
            })])
          }, () => null)
        } catch {}
      `)
      await expect(checkSource(source, { vm })).rejects.toThrow(/Only check.io/)
    })

    it("preserves ordinary exceptions and io rejection identity", async () => {
      const source = model(`
        let caught = 0
        try { c.exploreAsync(async () => 1, () => { throw "guest" }) }
        catch (e) { if (e === "guest") caught++ }
        try { c.exploreAsync(async () => await c.io("read", () => { throw "offline" }), () => null) }
        catch (e) { if (e === "offline") caught++ }
        c.assert(caught === 2, "lost exception")
      `)
      assert.equal((await checkSource(source, { vm })).status, "PASS")
    })
  })
}
