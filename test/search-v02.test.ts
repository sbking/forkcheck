import { Effect } from "effect"
import { assert, describe, expect, it } from "vitest"

import { annotateTrace } from "../src/domain/annotate.ts"
import { formatResult } from "../src/format-result.ts"
import { searchGuestSource } from "../src/guest/search.guest.bundle.ts"
import { checkSource, replay } from "../src/index.ts"
import { ModelFactory } from "../src/runtime/model-factory.ts"
import { mapJobLocations } from "../src/services/source-check-engine.ts"

const model = (body: string) => `export default function model(c) {\n${body}\n}`
const vms = process.env.FORKCHECK_REQUIRE_RUST === "1" ? (["ts", "rust"] as const) : (["ts"] as const)

const ring = model(`
  let p = 0
  c.stateKey(() => p)
  while (true) {
    if (c.maybe("advance")) p = (p + 1) % 3
    c.assert(p >= 0 && p < 3, "range")
  }
`)
const diamond = model(`
  let step = 0, ones = 0
  c.stateKey(() => [step, ones])
  c.assert(0 <= ones && ones <= step && step <= 100, "count")
  while (step < 100) {
    ones += c.maybe("bit") ? 1 : 0
    step++
    c.assert(0 <= ones && ones <= step && step <= 100, "count")
  }
`)
const actors = (bug: boolean) =>
  model(`
  let count = 0
  c.stateKey(() => count)
  for (const name of ["a0", "a1", "a2", "a3", "a4"]) {
    c.spawn(name, () => {
      ${bug ? 'const before = count; c.yield("read", { before }); count = before + 1' : 'c.yield("ready"); count = count + 1'}
    })
  }
  c.join()
  c.assert(count === 5, "lost update")
`)

for (const vm of vms) {
  describe(`search on ${vm}`, () => {
    it("finds the shallow bug before the first deep leaf and counts each prefix once", async () => {
      const source = model(`
        let p = 1
        while (p < 32768) {
          p = 2 * p + (c.maybe("bit") ? 1 : 0)
          c.assert(p !== 31, "forbidden node")
        }
      `)
      const result = await checkSource(source, { vm, maxBranches: 16 })
      assert.deepEqual(result.counterexamples[0]?.decisions.map(Number), [1, 1, 1, 1])
      assert.equal(result.metrics.maxDepthReached, 4)
      assert.equal(result.metrics.branches, 16)
      const full = await checkSource(model('for(let i=0;i<9;i++) c.maybe("bit")'), {
        vm,
        strategy: "hybrid",
        recordTree: true,
        maxTreeNodes: 2000,
      })
      assert.equal(full.status, "PASS")
      assert.equal(full.metrics.completed, 512)
      assert.equal(full.metrics.continuationsResumed, 1022)
      assert.equal(full.tree?.filter((node) => node.kind === "pass").length, 512)
    })

    it("closes the ring without confusing a visited state with a false assumption", async () => {
      const run = await checkSource(ring, { vm, maxDepth: 5 })
      assert.equal(run.status, "PASS")
      assert.equal(run.metrics.completed, 0)
      assert.include(formatResult(run), "completed: 0 (all paths closed by revisits)")
      assert.equal(run.metrics.statesVisited, 3)
      assert.equal(run.metrics.dedupPruned, 4)
      assert.equal(run.metrics.assumptionsPruned, 0)
      assert.equal(run.prefixStats[""]?.pruned, 4)
      const broken = ring.replace("p < 3", "p < 2")
      const failure = await checkSource(broken, { vm })
      assert.equal(failure.counterexamples[0]?.message, "range")
      assert.deepEqual((await replay(broken, [1, 1], { vm })).counterexamples, failure.counterexamples)
    })

    it("visits all 5,151 diamond states including the 101 terminal counts", async () => {
      const run = await checkSource(diamond, { vm, maxDepth: 100, maxBranches: 5051 })
      assert.equal(run.status, "PASS")
      assert.equal(run.metrics.statesVisited, 5151)
      assert.equal(run.metrics.completed, 101)
      assert.equal(run.metrics.dedupPruned, 4950)
      const broken = diamond.replace("step++", 'step++; c.assert(ones !== 3, "three ones")')
      assert.equal((await checkSource(broken, { vm })).status, "COUNTEREXAMPLE")
    }, 30000)

    it("distinguishes all 243 actor states and reproduces a stale read", async () => {
      const fixed = await checkSource(actors(false), { vm })
      assert.equal(fixed.status, "PASS")
      assert.equal(fixed.metrics.statesVisited, 243)
      const broken = actors(true)
      const failure = (await checkSource(broken, { vm })).counterexamples[0]
      assert.isDefined(failure)
      assert.equal(failure.message, "lost update")
      assert.deepEqual((await replay(broken, failure.decisions, { vm })).counterexamples, [failure])
    }, 15000)

    for (const [name, join, action] of [
      ["step", "c.join()", 'c.step("done")'],
      ["destructured join", "join()", 'c.step("done")'],
      ["choice", "c.join()", 'c.choose("next", [0, 1])'],
      ["async", "c.join()", "c.exploreAsync(async () => 1, () => null)"],
    ] as const) {
      it(`preserves the enclosing join across a daemon ${name}`, async () => {
        const source = model(`
          let open = false
          const { join } = c
          c.stateKey(() => open)
          c.spawn("worker", () => {
            while (true) {
              c.waitUntil(() => open)
              open = false
              ${action}
            }
          }, { daemon: true })
          ${join}; open = true; ${join}; open = true; ${join}; c.assert(false, "reached")
        `)
        const run = await checkSource(source, { vm })
        assert.equal(run.status, "COUNTEREXAMPLE")
        const [failure] = run.counterexamples
        assert.isDefined(failure)
        assert.equal(failure.message, "reached")
        assert.deepEqual((await replay(source, failure.decisions, { vm })).counterexamples, [failure])
      })
    }

    for (const [kind, action] of [
      ["step", 'c.step("poll")'],
      ["choice", 'c.maybe("poll")'],
      ["async", "c.exploreAsync(async () => 1, () => null)"],
    ] as const) {
      for (const [site, joins] of [
        ["sequential", 'c.join(); c.join(); c.assert(false, "reached")'],
        ["destructured", 'const { join } = c; join(); join(); c.assert(false, "reached")'],
        ["implicit", "c.join(); returned = true"],
      ] as const) {
        it(`keeps the ${site} join when rechecking a parked ${kind} predicate`, async () => {
          const source = model(`
            let returned = false
            c.stateKey(() => 0)
            c.spawn("d", () => c.waitUntil(() => {
              ${action}
              if (returned) c.assert(false, "reached")
              return false
            }), { daemon: true })
            ${joins}
          `)
          const result = await checkSource(source, { vm })
          assert.equal(result.status, "COUNTEREXAMPLE")
          const [failure] = result.counterexamples
          assert.isDefined(failure)
          assert.equal(failure.message, "reached")
          assert.lengthOf(
            failure.trace.filter((event) => event.kind === kind),
            3
          )
          assert.deepEqual((await replay(source, failure.decisions, { vm })).counterexamples, [failure])
        })
      }
    }

    it("distinguishes the implicit join from an earlier explicit join", async () => {
      const source = model(`
        let open = false
        c.stateKey(() => open)
        c.spawn("worker", () => {
          while (true) { c.waitUntil(() => open); open = false; c.step("done") }
        }, { daemon: true })
        c.join(); open = true; c.join(); open = true
      `)
      const run = await checkSource(source, { vm })
      assert.equal(run.status, "PASS")
      assert.equal(run.metrics.completed, 1)
      assert.equal(run.metrics.dedupPruned, 0)
    })

    it("merges equivalent keys, preserves types and skips memoization during replay", async () => {
      const source = model(`
        const alternate = c.maybe("path")
        c.dedup(alternate ? {b:2, a:1} : {a:1, b:2})
        c.dedup("1")
        c.dedup(1)
        c.assert(!c.maybe("fail"), "failure")
      `)
      const result = await checkSource(source, { vm, findAll: true })
      assert.equal(result.metrics.dedupPruned, 1)
      assert.equal(result.metrics.statesVisited, 3)
      assert.equal(result.counterexamples.length, 1)
      assert.equal((await replay(source, [1, 1], { vm })).status, "COUNTEREXAMPLE")
      await expect(checkSource(model("c.dedup({work: () => 1})"), { vm })).rejects.toThrow(/acyclic/)
    })

    it("reopens a state when a shorter path has more depth budget", async () => {
      const result = await checkSource(
        model(`
        if (!c.maybe("shortcut")) c.maybe("detour")
        c.dedup("merged")
        c.assert(!c.maybe("fail"), "reachable")
      `),
        { vm, strategy: "dfs", maxDepth: 2 }
      )
      assert.deepEqual(result.counterexamples[0]?.decisions.map(Number), [1, 1])
    })

    it("distinguishes adjacent call sites and checks steps and single-actor yields", async () => {
      const run = await checkSource(
        model(`
        c.stateKey(() => 0)
        c.step("here"); c.step("here")
        c.spawn("worker", () => { c.yield(); c.yield(); c.assert(false, "after") })
      `),
        { vm }
      )
      assert.equal(run.counterexamples[0]?.message, "after")
      const cycle = await checkSource(model('c.stateKey(() => 0); while(true) c.step("loop")'), { vm, timeoutMs: 1000 })
      assert.equal(cycle.metrics.dedupPruned, 1)
    })

    it("keeps const receiver aliases through nested closures and respects shadowing", async () => {
      const source = [
        "export default function model(check) {",
        "  const a = check, c = a",
        "  { const c = {step: () => 1}; c.step() }",
        "  const run = () => c.step('record')",
        "  run()",
        "  c.assert(false, 'boom')",
        "}",
      ].join("\n")
      const result = await checkSource(source, { vm })
      assert.deepEqual(
        result.counterexamples[0]?.trace.map((event) => event.line),
        [4, 6]
      )
    })

    it("keeps private data per instance and out of own keys", async () => {
      const run = await checkSource(
        model(`
        class Box { #n = 1; bump() { return ++this.#n } }
        const a = new Box()
        const b = new Box()
        if (c.maybe("increment")) a.bump()
        c.assert(b.bump() === 2 && Object.keys(a).length === 0, "private")
      `),
        { vm }
      )
      assert.equal(run.status, "PASS")
      await expect(checkSource(model("class Box { static #x = 1 }"), { vm })).rejects.toThrow(/WeakMap/)
    })

    it("supports numeric enums, reverse lookups and string enums", async () => {
      const result = await checkSource(
        'enum Phase { Idle, Done = 2 }\nenum Value { Name = "name" }\nexport default c => c.assert(Phase[2] === "Done" && Phase.Done === 2 && Value.Name === "name", "enum")',
        { vm }
      )
      assert.equal(result.status, "PASS")
    })
  })
}

it("maps optional VM job spans through the model factory and formats them", async () => {
  const run = await checkSource(model('c.exploreAsync(async () => 3, () => "failed")'))
  const failure = run.counterexamples[0]
  assert.isDefined(failure)
  const factory = new ModelFactory({ source: "", entryName: "model", lineOffset: 1 })
  const trace = mapJobLocations(
    [
      {
        kind: "async",
        schedule: [0, 1],
        value: '["number","3"]',
        jobLocations: [null, { line: searchGuestSource.split("\n").length + 8, column: 12 }],
      },
    ],
    factory
  )
  assert.include(
    formatResult({
      ...run,
      counterexamples: [{ ...failure, trace: await Effect.runPromise(annotateTrace(trace, "explore")) }],
    }),
    "job 1 at model.ts:7:12"
  )
})
