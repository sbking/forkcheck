import { Effect } from "effect"
import { assert, describe, expect, it } from "vitest"

import { annotateTrace } from "../src/domain/annotate.ts"
import { formatResult } from "../src/format-result.ts"
import { searchGuestSource } from "../src/guest/search.guest.bundle.ts"
import { checkSource, replay } from "../src/index.ts"
import { ModelFactory } from "../src/runtime/model-factory.ts"
import { mapJobLocations } from "../src/services/source-check-engine.ts"
import { finiteGraphs, pendingValues } from "./reduction-cases.ts"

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
    })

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

    for (const [name, init, key, body, count] of finiteGraphs) {
      it(`closes a finite graph at ${name}`, async () => {
        const source = model(`${init}; c.stateKey(()=>${key}); while(true){${body}}`)
        const run = await checkSource(source, { vm, maxBranches: 48 })
        assert.equal(run.status, "PASS")
        assert.equal(run.metrics.statesVisited, count)
      })
    }

    for (const [name, body] of pendingValues) {
      it(`keeps the pending value of ${name}`, async () => {
        const run = await checkSource(model(body), { vm })
        expect(run.counterexamples).toMatchObject([{ message: "lost" }])
        assert.isAbove(run.metrics.unsafeStateSkips ?? 0, 0)
      })
    }

    for (const [name, top] of [
      ["object key", 'const request={model:"sonnet",retries:2}'],
      ["member", 'const name=JSON.parse(\'{"model":"sonnet"}\').model'],
      ["class method", "class Store{ model(){} }"],
      ["class field", "class Store{ model=1 }"],
    ]) {
      it(`ignores an unrelated ${name} named like the entry`, async () => {
        const source = top + "\n" + ring
        const run = await checkSource(source, { vm, maxBranches: 8, maxDepth: 8 })
        assert.equal(run.status, "PASS")
        assert.equal(run.metrics.statesVisited, 3)
      })
    }

    it("reduces a module constant", async () => {
      const source = "const s={n:0}\n" + model('c.stateKey(()=>s);while(true) s.n=c.choose("v",[0,1,2])')
      const run = await checkSource(source, { vm, maxBranches: 12, maxDepth: 8 })
      assert.equal(run.status, "PASS")
      assert.equal(run.metrics.statesVisited, 3)
    })

    for (const [name, params, decl] of [
      ["parameter", "c,t", ""],
      ["var", "c", "var t"],
    ]) {
      it(`respects a ${name} shadowing a module constant`, async () => {
        const source = `const t={}
        export default function model(${params}){
          ${decl}
          const a={n:0}, b={n:0}
          t=c.maybe("side")?b:a
          c.stateKey(()=>[a,b,t])
          t.n=(t=a,c.choose("z",[1,1]))
          c.assert(!b.n,"lost")
        }`
        expect((await checkSource(source, { vm })).counterexamples).toMatchObject([{ message: "lost" }])
      })
    }

    for (const [name, replace] of [
      ["reassigned parameter", "c={...c,spawn:mine}"],
      ["replaced method", "Object.assign(c,{spawn:mine})"],
    ]) {
      it(`keeps a pending value across a ${name}`, async () => {
        const source = model(`
          const {step}=c, q=[c.choose("d",[0,1])]
          let out=0
          c.stateKey(()=>[q,out])
          const mine=(name,body)=>{out=q.pop()+(body(),0)}
          ${replace}
          c.spawn("w",()=>step("inside"))
          c.assert(!out,"lost")
        `)
        expect((await checkSource(source, { vm })).counterexamples).toMatchObject([{ message: "lost" }])
      })
    }

    it("keeps the rest of an optional chain conditional", async () => {
      const source = model(`
        const seen=null
        const n=seen?.push(c.maybe("id")).length
        c.assert(n===undefined,"unexpected length")
      `)
      const run = await checkSource(source, { vm })
      assert.equal(run.status, "PASS")
      assert.equal(run.metrics.branches, 1)
    })

    it("does not call a check getter to identify a method", async () => {
      const source = model(`
        let n=c.choose("d",[0,1]), reads=0
        const pick=c.choose
        c.stateKey(()=>[n,reads])
        Object.defineProperty(c,"choose",{get(){reads++; n=0; return pick}})
        const t=n+c.choose("z",[0,0])
        c.assert(reads===1,"repeated getter")
        c.assert(!t,"lost")
      `)
      expect((await checkSource(source, { vm })).counterexamples).toMatchObject([{ message: "lost" }])
    })

    for (const [name, setup, invoke] of [
      ["statement", "", "seen.push"],
      ["return", "c.stateKey(()=>0)", "return seen.push"],
    ]) {
      it(`reports the original method name in a ${name}`, async () => {
        const source = model(`${setup}\nconst seen=new Set()\n${invoke}(c.choose("id",[1,2]))`)
        const run = await checkSource(source, { vm })
        assert.include(run.counterexamples[0]?.message ?? "", "seen.push is not a function")
        assert.notInclude(JSON.stringify(run.counterexamples), "__forkcheck")
      })
    }

    it("omits the call-site hook from errors for non-callable check methods", async () => {
      await expect(checkSource(model('c.maybe=1; c.maybe("fee")'), { vm })).rejects.toThrow(
        /TypeError: c\.maybe is not a function/
      )
      const source = model('c.maybe("start"); c.maybe=1; const {maybe}=c; maybe("fee")')
      expect((await checkSource(source, { vm })).counterexamples).toMatchObject([
        { message: "Uncaught TypeError: maybe is not a function." },
      ])
    })

    it("leaves a reassigned let alias alone", async () => {
      const run = await checkSource(
        model(`
        let api=c, n=0
        api={step(){n++}}
        api.step("wrapper")
        c.assert(n===1,"skipped the wrapper")
      `),
        { vm }
      )
      assert.equal(run.status, "PASS")
    })

    it("remembers which equal object a repeated reference points to", async () => {
      const run = await checkSource(
        model(`
        const a={}, b={}, target=c.maybe("key")?a:b
        c.dedup([a,b,target])
        c.assert(target!==a,"lost")
      `),
        { vm }
      )
      expect(run.counterexamples).toMatchObject([{ message: "lost", decisions: [1] }])
    })

    it("keeps a pending operand when a generator runs later", async () => {
      const source = `export default ({ stateKey, choose, step, assert }) => {
        const q=[]
        stateKey(()=>q)
        q.push(choose("n",[0,1]))
        function* walk() { step("in"); yield 0 }
        const w=walk()
        const total=q.pop()+w.next().value
        assert(total===0,"lost")
      }`
      const run = await checkSource(source, { vm })
      expect(run.counterexamples).toMatchObject([{ message: "lost", decisions: [1] }])
    })

    it("keeps a pending return across generator cleanup", async () => {
      const source = model(`
        c.stateKey(()=>0)
        const cleanup=function*(){c.step("release");yield}
        const it=cleanup()
        try { if(!c.maybe("commit")) return } finally { it.next() }
        c.assert(false,"continued")
      `)
      expect((await checkSource(source, { vm })).counterexamples).toMatchObject([
        { message: "continued", decisions: [1] },
      ])
    })

    it("skips visits inside async helpers and functions they call", async () => {
      const run = await checkSource(
        model(`
        c.stateKey(()=>0)
        function tick(){c.step("inside")}
        async function work(){ c.step("work"); tick() }
        work()
      `),
        { vm }
      )
      assert.equal(run.status, "PASS")
      assert.equal(run.metrics.unsafeStateSkips, 2)
    })

    for (const pause of ["", 'c.yield("start",{id})']) {
      it(`retires a throwing actor before another join ${pause}`, async () => {
        const source = model(`
          const {stateKey, spawn, step, join, assert}=c
          let crashes=0, last=null
          stateKey(()=>[crashes,last])
          for (const id of [0,1]) spawn("w"+id,()=>{
            ${pause}
            if(!crashes){crashes++; throw Error("crash")}
            step("survived")
            last=id
          })
          try{join()}catch{join()}
          assert(last!==0,"w0 won")
        `)
        const run = await checkSource(source, { vm })
        const failure = run.counterexamples[0]
        assert.isDefined(failure)
        assert.equal(failure.message, "w0 won")
        const step = failure.trace.find((e) => e.kind === "step" && e.event === "survived")
        expect(step?.frames?.map((f) => f.status)).toEqual(["running", "done"])
        assert.deepEqual((await replay(source, failure.decisions, { vm })).counterexamples, run.counterexamples)
      })
    }

    for (const [name, src] of [
      ["model", 'export default function* model(c){c.assert(false,"never ran")}'],
      ["actor", model('c.maybe("bit"); c.spawn("a",function*(){c.assert(false,"never ran")})')],
      ["bound actor", model('function* worker(){yield 1}; c.spawn("a",worker.bind(null))')],
      ["async generator", model('c.spawn("a",async function*(){yield 1})')],
    ] as const) {
      it(`refuses a generator as the ${name}`, async () => {
        await expect(checkSource(src, { vm })).rejects.toThrow(/must not be a generator/)
      })
    }

    it("does not read a returned object's custom tag to check for a generator", async () => {
      const run = await checkSource(
        model(`
        let reads=0
        c.spawn("actor",()=>({get [Symbol.toStringTag](){reads++;return "Generator"}}))
        c.spawn("custom",()=>({get [Symbol.toPrimitive](){reads++;return ()=>""}}))
        c.spawn("string",()=>({get toString(){reads++;return ()=>""}}))
        c.spawn("null",()=>Object.create(null))
        c.join()
        c.assert(!reads,"tag read")
      `),
        { vm }
      )
      assert.equal(run.status, "PASS")
    })

    it("skips an argument when the helper has been reassigned", async () => {
      const run = await checkSource(
        model(`
        function apply(x) {}
        let n=0
        apply=x=>{n=x}
        c.stateKey(()=>n)
        apply(c.choose("n",[0,1]))
        c.assert(!n,"lost")
      `),
        { vm }
      )
      expect(run.counterexamples).toMatchObject([{ message: "lost" }])
      assert.isAbove(run.metrics.unsafeStateSkips ?? 0, 0)
    })

    it("prints thrown null as a JavaScript value", async () => {
      const run = await checkSource(model('if(c.maybe("bad"))throw null'), { vm })
      expect(run.counterexamples).toMatchObject([{ message: "Uncaught null", exception: true, decisions: [1] }])
    })

    it("keeps ordinary application errors distinct from unsupported operations", async () => {
      const run = await checkSource(model('if(c.maybe("bad"))throw new TypeError("Refunds are not supported.")'), {
        vm,
      })
      expect(run.counterexamples).toMatchObject([
        { message: "Uncaught TypeError: Refunds are not supported.", exception: true },
      ])
    })

    it("closes the graph for two workers sharing one body", async () => {
      const run = await checkSource(
        model(`
        const pc = [0, 0], got = [0, 0]
        let lock = false
        c.stateKey(() => [pc, got, lock])
        function worker(id) {
          while (true) {
            pc[id] = 1; c.waitUntil(() => !lock); lock = true
            pc[id] = 2; c.yield("critical"); got[id] = (got[id] + 1) % 3; lock = false
            pc[id] = 3; c.yield("rest")
          }
        }
        for (const id of [0, 1]) c.spawn("w" + id, () => worker(id), { daemon: true })
        c.join()
      `),
        { vm, maxBranches: 100 }
      )
      assert.equal(run.status, "PASS")
      assert.equal(run.metrics.branches, 72)
    })

    it("merges equal lists of object moves within the branch budget", async () => {
      const run = await checkSource(
        model(`
        let a = 0, b = 0
        c.stateKey(() => [a, b])
        while (true) {
          const moves = [{ kind: "incA" }, { kind: "incB" }].filter(m => (m.kind === "incA" ? a : b) < 9)
          if (!moves.length) return
          const m = c.choose("next", moves)
          if (m.kind === "incA") a++; else b++
        }
      `),
        { vm, maxBranches: 100 }
      )
      assert.equal(run.status, "PASS")
      assert.equal(run.metrics.branches, 82)
    })

    it("follows direct calls to local helpers and named actor bodies through API aliases", async () => {
      const run = await checkSource(
        model(`
        const api = c
        const { spawn: start, choose: pick } = api
        const n = [0, 0]
        c.stateKey(() => n)
        const advance = () => {
          const next = ["0 step", "1 step"].filter(m => n[Number(m[0])] < 6)
          if (!next.length) return false
          n[+pick("next", next).split(" ")[0]]++
          return true
        }
        function worker() { while (advance()) {} }
        start("actor", worker)
      `),
        { vm, maxBranches: 50 }
      )
      assert.equal(run.status, "PASS")
      assert.equal(run.metrics.branches, 37)
      assert.equal(run.metrics.unsafeStateSkips, 0)
    })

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
        c.dedup(alternate ? Object.assign({a:1}, {b:2}) : {a:1, b:2})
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

    for (const [name, body] of [
      [
        "an early return while parked",
        `
        let ready = false
        c.stateKey(() => ready)
        c.spawn("reader", () => {
          try { if (!ready) return }
          finally { c.waitUntil(() => ready); c.yield("cleanup") }
          c.assert(false, "continued")
        })
        c.spawn("writer", () => { ready = true })
      `,
      ],
      [
        "a suspended join",
        `
        c.stateKey(() => 0)
        c.spawn("worker", () => { c.step("inside") })
        try { if (!c.maybe("commit")) return } finally { c.join() }
        c.assert(false, "continued")
      `,
      ],
      [
        "a pending throw through a helper",
        `
        c.stateKey(() => 0)
        const cleanup = () => c.step("inside")
        try {
          try { if (!c.maybe("commit")) throw "stop" } finally { cleanup() }
        } catch { return }
        c.assert(false, "continued")
      `,
      ],
      [
        "a join through a method alias",
        `
        const { join: finish, step } = c
        c.stateKey(() => 0)
        c.spawn("worker", () => step("inside"))
        try { if (!c.maybe("commit")) return } finally { finish() }
        c.assert(false, "continued")
      `,
      ],
      [
        "a return through a chain of helpers with a second safe caller",
        `
        const { step: tick } = c
        const run = () => tick("inside")
        function cleanup() { run() }
        c.stateKey(() => 0)
        try { if (!c.maybe("commit")) return } finally { cleanup() }
        run()
        c.assert(false, "continued")
      `,
      ],
      [
        "a return through an escaped helper",
        `
        const tick = c.step
        function cleanup() { tick("inside") }
        const callbacks = [cleanup]
        c.stateKey(() => 0)
        try { if (!c.maybe("commit")) return } finally { callbacks[0]() }
        cleanup()
        c.assert(false, "continued")
      `,
      ],
      ...["break", "continue"].map(
        (jump) =>
          [
            jump,
            `
        c.stateKey(() => 0)
        for (let i = 0; i < 1; i++) {
          try { if (!c.maybe("commit")) ${jump} } finally { c.step("cleanup") }
          c.assert(false, "continued")
        }
      `,
          ] as const
      ),
    ] as const) {
      it(`preserves ${name} during cleanup`, async () => {
        const source = model(body)
        const run = await checkSource(source, { vm })
        expect(run.counterexamples).toMatchObject([{ message: "continued", decisions: [1] }])
        assert.deepEqual((await replay(source, [1], { vm })).counterexamples, run.counterexamples)
      })
    }

    it("keeps the left side of a compound assignment while a join runs", async () => {
      const source = model(`
        const { join: finish } = c
        let n = "A"
        c.stateKey(() => n)
        if (c.maybe("first")) n = "B"
        c.spawn("writer", () => { n = ""; c.step("reset") })
        n += finish()
        c.assert(n !== "Bundefined", "lost")
      `)
      expect((await checkSource(source, { vm })).counterexamples).toMatchObject([{ message: "lost", decisions: [1] }])
    })

    for (const [entry, tail, invoke] of [
      ["export default function model(c, inner = false)", "", "model(c, true)"],
      ["const model = (c, inner = false) =>", "const again = model; export default again", "again(c, true)"],
      ["export default function model(c, inner = false)", "function cleanup(c) { model(c, true) }", "cleanup(c)"],
      ["export default function model(c, inner = false)", "const obj={model}", "obj.model(c,true)"],
      ["export default function model(c, inner = false)", 'let run; const obj={[(run=model,"key")]:1}', "run(c,true)"],
      [
        "export default function model(c, inner = false)",
        "class Store{ model(c){ model(c,true) }}",
        "new Store().model(c)",
      ],
    ]) {
      it(`keeps a pending return when cleanup re-enters via ${invoke}`, async () => {
        const source = `${entry} {
          if (inner) { c.step("cleanup"); return }
          c.stateKey(() => 0)
          try { if (!c.maybe("first")) return } finally { ${invoke} }
          c.assert(false, "continued")
        }
        ${tail}`
        expect((await checkSource(source, { vm })).counterexamples).toMatchObject([
          { message: "continued", decisions: [1] },
        ])
      })
    }

    for (const [name, setup, bug] of [
      ["sharing", "const a = {}; const key = [a, bit ? a : {}]", "key[0] === key[1]"],
      ["map and set aliases", "const a = {}; const key = new Map([[a, new Set([bit ? a : {}])]])", "key.get(a).has(a)"],
      ["key order", "const key = bit ? {b:2,a:1} : {a:1,b:2}", 'Object.keys(key)[0] === "b"'],
      ["array properties", "const key = []; key.closed = bit", "key.closed"],
      ["null prototypes", "const key = bit ? {} : Object.create(null)", '"constructor" in key'],
      ["hidden properties", 'const key = Object.defineProperty({}, "flag", {value:bit})', "key.flag"],
      [
        "attributes",
        'const key = Object.defineProperty({}, "flag", {value:1,writable:bit})',
        'Object.getOwnPropertyDescriptor(key,"flag").writable',
      ],
      ["frozen objects", "const key = {}; if (bit) Object.freeze(key)", "Object.isFrozen(key)"],
      ["symbol properties", "const key = {[Symbol.toStringTag]:bit}", "key[Symbol.toStringTag]"],
    ] as const) {
      it(`preserves ${name} in automatic and manual keys`, async () => {
        for (const visit of ["c.dedup(key)", 'c.stateKey(() => key); c.step("check")']) {
          const source = model(`const bit = c.maybe("variant"); ${setup}; ${visit}; c.assert(!(${bug}), "distinct")`)
          expect((await checkSource(source, { vm })).counterexamples).toMatchObject([
            { message: "distinct", decisions: [1] },
          ])
        }
      })
    }

    it("rejects accessors without reading them and still merges equal graphs", async () => {
      await expect(checkSource(model("c.dedup({ get x() { return 1 } })"), { vm })).rejects.toThrow(/accessors/)
      const result = await checkSource(model('c.maybe("side"); const a = {}; c.dedup([a,a])'), { vm })
      assert.equal(result.metrics.dedupPruned, 1)
    })

    it("preserves hidden attributes in captured actor locals", async () => {
      const source = model(`
        c.stateKey(() => 0)
        c.spawn("a", () => {
          const a = {}
          if (c.maybe("seal")) Object.freeze(a)
          c.yield("stored", { a })
          c.assert(!Object.isFrozen(a), "frozen")
        })
      `)
      expect((await checkSource(source, { vm })).counterexamples).toMatchObject([{ message: "frozen" }])
    })

    for (const [name, body, path] of [
      [
        "a consumed operand",
        'const q=[]; c.stateKey(() => q); q.push(c.choose("n",[0,1])); const n=q.pop()+Number(c.maybe("fee")); c.assert(n<2,"lost")',
        [1, 1],
      ],
      [
        "a pending operand across a helper call",
        'const { maybe: flip } = c; const fee = () => flip("fee"); const q=[]; c.stateKey(() => q); q.push(c.choose("n",[0,1])); const total=q.pop()+fee(); c.assert(total<2,"lost")',
        [1, 1],
      ],
      [
        "a pending operand at an aliased method",
        'const api=c, flip=api.maybe; c.stateKey(() => 0); const n=flip("one")+flip("two"); c.assert(n<2,"lost")',
        [1, 1],
      ],
      [
        "two inline choices",
        'c.stateKey(() => 0); c.assert(Number(c.maybe("a"))+Number(c.maybe("b"))<2,"lost")',
        [1, 1],
      ],
      [
        "an extra option",
        'c.stateKey(() => 0); const n=c.choose("next",c.maybe("more")?[0,1]:[0]); c.assert(n===0,"lost")',
        [1, 1],
      ],
      [
        "equal length options",
        'c.stateKey(() => 0); const n=c.choose("next",c.maybe("more")?[1]:[0]); c.assert(n===0,"lost")',
        [1],
      ],
      [
        "an object option",
        'const x={}; c.stateKey(() => x); const n=c.choose("next",c.maybe("more")?[x]:[{}]); c.assert(n!==x,"lost")',
        [1],
      ],
    ] as const) {
      it(`keeps ${name} at a choice`, async () => {
        expect((await checkSource(model(body), { vm })).counterexamples).toMatchObject([
          { message: "lost", decisions: path },
        ])
      })
    }

    for (const option of ["() => bit", "{get flag() { throw 'accessed' }}", "Object.create({})"]) {
      it(`skips an opaque option without invalidating the projection: ${option}`, async () => {
        const source = model(`
          const bit = c.maybe("bit")
          c.stateKey(() => 0)
          c.choose("next", [${option}])
          c.assert(!bit, "lost")
        `)
        const run = await checkSource(source, { vm })
        expect(run.counterexamples).toMatchObject([{ message: "lost", decisions: [1] }])
        assert.equal(run.metrics.unsafeStateSkips, 2)
      })
    }

    it("reports skipped stateKey visits at unknown positions", async () => {
      const result = await checkSource(model('c.stateKey(() => 0); const obj={c}; obj.c.step("a"); obj.c.step("b")'), {
        vm,
      })
      assert.equal(result.metrics.unknownSiteSkips, 2)
      assert.include(formatResult(result), "source position was unknown")
    })

    it("marks a partial recorded tree without truncating the search", async () => {
      const source = model('c.maybe("a")')
      const partial = await checkSource(source, { vm, recordTree: true, maxTreeNodes: 4 })
      assert.equal(partial.status, "PASS")
      assert.equal(partial.truncated, false)
      assert.equal(partial.treeOverflow, true)
      assert.include(formatResult(partial), "maxTreeNodes=4")
      const exact = await checkSource(source, { vm, recordTree: true, maxTreeNodes: 5 })
      assert.equal(exact.treeOverflow, false)
    })

    it("preserves earlier failures and the schedule, location and replay of an uncaught exception", async () => {
      const source = model(`
        let session = null
        c.spawn("login", () => { session = { hits: 0 } })
        c.spawn("request", () => { session.hits++; c.assert(false, "stale") })
      `)
      const run = await checkSource(source, { vm, findAll: true })
      expect(run.counterexamples).toMatchObject([
        { message: "stale", decisions: [0] },
        {
          exception: true,
          modelLocation: { line: 5 },
          decisions: [1],
          trace: [{ kind: "schedule", actor: "request" }],
        },
      ])
      assert.include(
        formatResult(run, (picks) => "forkcheck m.ts --replay " + picks),
        "Replay: forkcheck m.ts --replay 1"
      )
      assert.deepEqual((await replay(source, [1], { vm })).counterexamples, run.counterexamples.slice(1))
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
