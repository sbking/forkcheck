import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"

import { GuestExecutionError } from "../src/domain/errors/guest-execution-error.ts"
import { ForkCheckNodeLayer } from "../src/node.ts"
import { ModelSyntaxError } from "../src/runtime/model-syntax-error.ts"
import { UnsupportedImportError } from "../src/runtime/unsupported-import-error.ts"
import { ForkCheckEngine } from "../src/services/fork-check-engine.ts"

const vms = process.env.FORKCHECK_REQUIRE_RUST === "1" ? (["ts", "rust"] as const) : (["ts"] as const)

const project = Effect.gen(function* project() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped()
  const root = yield* fs.realPath(dir)

  const write = Effect.fnUntraced(function* write(name: string, source: string) {
    const file = path.join(root, name)
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, source)

    return file
  })

  return { write, engine: yield* ForkCheckEngine }
})

layer(ForkCheckNodeLayer)("file model modules", (it) => {
  for (const vm of process.env.FORKCHECK_REQUIRE_RUST === "1" ? (["ts", "rust"] as const) : (["ts"] as const)) {
    for (const [name, statement, dependency] of [
      [
        "a default import",
        'import {again} from "./h.js"',
        'import model from "./model.js"; export const again=c=>model(c)',
      ],
      ["a self import", 'import again from "./model.js"', ""],
      ["a namespace import", 'import * as self from "./model.js"; const again=c=>self.default(c)', ""],
      ["a re-export", 'import {again} from "./h.js"', 'export {default as again} from "./model.js"'],
    ] as const) {
      it.effect(`keeps pending cleanup across ${name} on ${vm}`, () =>
        Effect.gen(function* reentered() {
          const { write, engine } = yield* project
          if (dependency) yield* write("h.ts", dependency)
          const path = yield* write(
            "model.ts",
            `${statement}
            let depth=0
            export default function model(c){
              const {stateKey,step,maybe}=c
              if(depth){ step("cleanup");return }
              stateKey(()=>0)
              depth=1
              try{if(!maybe("commit"))return}finally{again(c)}
              c.assert(false,"continued")
            }`
          )
          const result = yield* engine.checkFile(path, { vm })
          assert.equal(result.counterexamples[0]?.message, "continued")
          assert.deepEqual(result.counterexamples[0]?.decisions.map(Number), [1])
        })
      )
    }
  }

  it.effect("links one copy per file, preserves live bindings and isolates same-named sibling helpers", () =>
    Effect.gen(function* linkedGraph() {
      const { write, engine } = yield* project
      yield* write("count.ts", "export let count = 0\nexport function bump() { count++ }")
      yield* write(
        "left/index.ts",
        [
          'import { bump } from "../count"',
          "const amount = 1",
          "export default function add(n: number) { bump(); return n + amount }",
        ].join("\n")
      )
      yield* write(
        "right.js",
        [
          'import * as counter from "./count.js"',
          "const amount = 2",
          "export function add(n) { counter.bump(); return n + amount }",
        ].join("\n")
      )
      yield* write("barrel.ts", 'export { add as right } from "./right.js"')

      const file = yield* write(
        "bank.forkcheck.ts",
        [
          'import type { CheckAPI } from "forkcheck"',
          'import { type Ignored } from "no-runtime"',
          'export type { Money } from "types"',
          'import left from "./left"',
          'import { right as other } from "./barrel.ts"',
          'import { count } from "./count.ts"',
          "export function model(check: CheckAPI) {",
          "  const balance = other(left(0))",
          '  check.step("transferred")',
          '  check.assert(count === 2 && balance === 3, "bad linkage")',
          '  check.assert(!check.maybe("lose ack"), "lost ack")',
          "}",
        ].join("\n")
      )

      const result = yield* engine.checkFile(file)
      const [failure] = result.counterexamples
      assert.isDefined(failure)
      assert.strictEqual(failure.message, "lost ack")
      assert.deepStrictEqual(
        failure.trace.map((event) => event.line),
        [9, 11, 11]
      )
      assert.deepStrictEqual(failure.decisions.map(Number), [1])
      const replayed = yield* engine.replayFile(file, failure.decisions)
      assert.deepStrictEqual(replayed.counterexamples, [failure])

      yield* write("count.ts", "export let count = 0\nexport function bump() { count += 2 }")
      const changed = yield* engine.checkFile(file)
      assert.strictEqual(changed.counterexamples[0]?.message, "bad linkage")
    }).pipe(Effect.scoped)
  )

  it.effect("resolves recursive helpers and live export updates across a .js alias cycle", () =>
    Effect.gen(function* cycle() {
      const { write, engine } = yield* project
      const a = yield* write(
        "a.ts",
        [
          'import { second } from "./b"',
          "export let visits = 0",
          "export function first(n: number): number { visits++; return n === 0 ? 0 : 1 + second(n - 1) }",
          'export default c => c.assert(first(3) === 3 && visits === 2, "cycle")',
        ].join("\n")
      )
      yield* write(
        "b.ts",
        [
          'import { first, visits } from "./a.js"',
          "export function second(n: number): number { return visits > 0 ? (n === 0 ? 0 : 1 + first(n - 1)) : -1 }",
        ].join("\n")
      )
      assert.strictEqual((yield* engine.checkFile(a)).status, "PASS")
      yield* write("b.ts", 'import { visits } from "./a.js"\nexport const second = visits')
      const early = yield* Effect.flip(engine.checkFile(a))
      assert.include(early.message, "before initialization")
    }).pipe(Effect.scoped)
  )

  it.effect("pinpoints errors in typed helpers and in the entry after multiline imports", () =>
    Effect.gen(function* helperLocations() {
      const { write, engine } = yield* project

      const file = yield* write(
        "main.ts",
        [
          "import {",
          "  test",
          '} from "./helper"',
          "export default function model(m) {",
          '  m.step("before"); test()',
          "  const state: null = null; state.bad",
          "}",
        ].join("\n")
      )

      const helper = yield* write("helper.ts", "export function test() {\n  const x: number = ;\n}")
      const syntax = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(syntax, ModelSyntaxError)
      assert.deepStrictEqual(syntax.location, { file: helper, line: 2, column: 20 })

      yield* write("helper.ts", "export function test() {\n  const state: null = null; state.bad\n}")
      const runtime = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(runtime, GuestExecutionError)
      assert.deepStrictEqual(runtime.modelLocation, { file: helper, line: 2, column: 28 })

      yield* write("helper.ts", "export function test() {}")
      const entry = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(entry, GuestExecutionError)
      assert.deepStrictEqual(entry.modelLocation, { file, line: 6, column: 28 })
    }).pipe(Effect.scoped)
  )

  it.effect("exports every variable in one declaration, live and at its own position", () =>
    Effect.gen(function* exportLists() {
      const { write, engine } = yield* project
      const values = yield* write(
        "values.ts",
        [
          "export const p: number = 1 /* a, b */ , q = 2, // c, d",
          "  r = (() => 3)()",
          "export let a, b = 4",
          "export function set() { a = 9 }",
          "export const f = (x: number): number => x * 2, g = () => f(3), { h, i: j } = { h: 5, i: 6 }",
        ].join("\n")
      )
      const file = yield* write(
        "main.ts",
        [
          'import { p, q, r, a, b, set, f, g, h, j } from "./values"',
          "export const s = 7, t = 8",
          "export default (check: any) => {",
          "  set()",
          '  const all = [p, q, r, a, b, f(1), g(), h, j, s, t].join(" ")',
          '  check.assert(all === "1 2 3 9 4 2 6 5 6 7 8", all)',
          "}",
        ].join("\n")
      )
      const result = yield* engine.checkFile(file)
      assert.strictEqual(result.status, "PASS", result.counterexamples[0]?.message)

      yield* write("values.ts", "export const p = 1, q = (null as any).field")
      const error = yield* Effect.flip(engine.checkFile(file))
      // The missing names are reported first, so import only what is there.
      assert.instanceOf(error, UnsupportedImportError)
      yield* write("main.ts", 'import { p } from "./values"\nexport default () => p')
      const located = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(located, GuestExecutionError)
      assert.deepStrictEqual(located.modelLocation, { file: values, line: 1, column: 25 })
    }).pipe(Effect.scoped)
  )

  it.effect("throws when a module reads an exported variable before its declaration runs", () =>
    Effect.gen(function* uninitializedExports() {
      const { write, engine } = yield* project
      const file = yield* write("main.ts", 'import { a } from "./values"\nexport default () => a')
      for (const vm of vms) {
        for (const source of [
          "export const a = typeof b, b = 1",
          "export const a = b\nexport const b = 1",
          "const read = () => b\nexport const a = read()\nexport let b = 1",
          "export const a = b\nexport class b {}",
          "export const a = b\nexport const { b } = { b: 1 }",
        ]) {
          yield* write("values.ts", source)
          const error = yield* Effect.flip(engine.checkFile(file, { vm }))
          assert.instanceOf(error, GuestExecutionError, `${vm}: ${source}`)
          assert.include(error.message, "ReferenceError", `${vm}: ${source}`)
        }
      }
    }).pipe(Effect.scoped)
  )

  it.effect("shows importers every later value of an exported variable", () =>
    Effect.gen(function* liveExports() {
      const { write, engine } = yield* project
      const file = yield* write(
        "main.ts",
        [
          'import first, { a, set } from "./values"',
          'import * as values from "./values"',
          "export default (check: any) => {",
          "  const before = a",
          "  set()",
          '  check.assert([before, a, values.a, first, values.default].join(" ") === "1 9 9 3 3", "stale")',
          "}",
        ].join("\n")
      )
      for (const vm of vms) {
        for (const update of ["a = 9", "a += 8", "[a] = [9]", "({ x: a } = { x: 9 })", "for (a of [9]);"]) {
          yield* write("values.ts", `let a = 1\nexport { a }\nexport const set = () => { ${update} }\nexport default 3`)
          const result = yield* engine.checkFile(file, { vm })
          assert.strictEqual(result.status, "PASS", `${vm}: ${update}`)
        }
      }
    }).pipe(Effect.scoped)
  )

  for (const [name, expected, files] of [
    [
      "lists a namespace's names in JavaScript's order",
      "Z,a,default,z",
      {
        "main.ts": 'import * as ns from "./a"\nconst got = Object.keys(ns)',
        "a.ts": "export default 1\nexport const z = 1, a = 2\nexport let Z = 3",
      },
    ],
    [
      "orders names from a barrel",
      "a,b,z",
      {
        "main.ts": 'import * as ns from "./a"\nconst got = Object.keys(ns)',
        "a.ts": 'export * from "./b"\nexport { b } from "./c"\nexport const a = 2',
        "b.ts": "export const z = 1",
        "c.ts": "export const b = 1",
      },
    ],
    [
      "sees a default function and class change",
      "1,2,1,2",
      {
        "main.ts":
          'import f, { set } from "./a"\nimport K, { swap } from "./b"\nconst got = [f(), (set(), f()), K.n, (swap(), K.n)]',
        "a.ts": "export default function f() { return 1 }\nexport const set = () => { (f as any) = () => 2 }",
        "b.ts": "export default class K { static n = 1 }\nexport const swap = () => { (K as any) = { n: 2 } }",
      },
    ],
    [
      "keeps the value of a default expression",
      "1,2",
      {
        "main.ts": 'import first, { a } from "./a"\nconst got = [first, a]',
        "a.ts": "export let a = 1\nexport default a\na = 2",
      },
    ],
    [
      "calls a function through a star export in a cycle",
      "2",
      {
        "main.ts": 'import { get } from "./a"\nconst got = [get()]',
        "a.ts": 'export * from "./b"\nexport const a = 2',
        "b.ts": 'import { a } from "./a"\nexport function get() { return a }',
      },
    ],
    [
      "declares functions before any module in a cycle runs",
      "early",
      {
        "main.ts": 'import { got } from "./a"',
        "a.ts": 'import { value } from "./b"\nexport function name() { return "early" }\nexport const got = [value]',
        "b.ts": 'import { name } from "./a"\nexport const value = name()',
      },
    ],
    [
      "loads an import before the statements above it",
      "2",
      { "main.ts": 'const got = [read()]\nimport { read } from "./a"', "a.ts": "export const read = () => 2" },
    ],
    [
      "accepts a first line that starts with #!",
      "1",
      {
        "main.ts": '#!/usr/bin/env node\nimport { a } from "./a"\nconst got = a',
        "a.ts": "#!/usr/bin/env node\nexport const a: number = 1",
      },
    ],
    [
      "gives string enum members the values TypeScript does",
      '[["Open","Open"],["Legacy","Open"],["Old","Open"],["x-y","ab"],["T","tab"]] [["A","Open"],["B","k"],["C","k1"],["D","E-1"],["E","kx"]]',
      {
        "main.ts":
          'import { State, Other } from "./a"\nconst got = [State, Other].map((e) => JSON.stringify(Object.entries(e))).join(" ")',
        "a.ts": [
          'const k = "k", open: any = "x"',
          'export enum State { Open = "Open", Legacy = Open, Old = State.Legacy, "x-y" = "a" + "b", T = `t${"ab"}` }',
          'export enum Other { A = State.Open, B = k, C = B + "1", D = "E" + -1, E = k + open }',
        ].join("\n"),
      },
    ],
    [
      "keeps the reverse names of numeric enums and the members TypeScript can't type",
      "A,1,B,2,true,x,F,open,F,cast,H",
      {
        "main.ts": [
          'import "./a"',
          'enum N { A = 1, B, C = A | B, D = "d", E = -1 }',
          `const json = JSON.parse('"open"'), cast: any = "cast"`,
          'enum Untyped { F = "x" as any }',
          "enum Loaded { F = json, H = cast }",
          "const got = [N[1], N.A, N[2], N.B, N[N.E] === 'E' && !('d' in N), Untyped.F, Untyped['x' as any]]",
          "got.push(Loaded.F, Loaded['open' as any], Loaded.H, Loaded['cast' as any])",
        ].join("\n"),
        "a.ts": "export {}",
      },
    ],
    [
      "passes no `this` to an imported function",
      "false,false,false,false,true,case",
      {
        "main.ts": [
          'import { bare } from "./a"',
          "const got: any[] = []",
          "bare?.()",
          "got.push(bare(), bare?.(), bare`text`)",
          "if (got) got.push(bare?.())",
          "{ const bare = () => true; got.push(bare?.()) }",
          "switch (false) { case bare?.(): bare?.(); got.push('case') }",
        ].join("\n"),
        "a.ts": "export function bare(this: any, ..._: any[]) { return this !== undefined }",
      },
    ],
    [
      "keeps the variable of a default generator",
      "2",
      {
        "main.ts": 'import { read } from "./a"\nconst got = [read()]',
        "a.ts": "export default function* f() { yield 2 }\nexport const read = () => f().next().value",
      },
    ],
    [
      "names an anonymous default as JavaScript does",
      "default,default,default",
      {
        "main.ts":
          'import a from "./a"\nimport b from "./b"\nimport c from "./c"\nconst got = [a.name, b.name, c.name]',
        "a.ts": "export default function () {}",
        "b.ts": "export default (() => 1)",
        "c.ts": "export default class {}",
      },
    ],
    [
      "refuses to assign to an import",
      "TypeError,TypeError,1",
      {
        "main.ts": [
          'import * as ns from "./a"',
          'import { a } from "./a"',
          "const attempt = (run: () => void) => { try { run(); return 0 } catch (error: any) { return error.name } }",
          "const got = [attempt(() => { (ns as any) = 1 }), attempt(() => { (a as any) = 2 }), a]",
        ].join("\n"),
        "a.ts": "export let a = 1",
      },
    ],
  ] as const) {
    it.effect(name, () =>
      Effect.gen(function* linkedAsInJavaScript() {
        const { write, engine } = yield* project
        for (const [file, source] of Object.entries(files)) yield* write(file, source)
        const file = yield* write(
          "main.ts",
          `${files["main.ts"]}\nexport default (check: any) => check.assert(String(got) === ${JSON.stringify(expected)}, String(got))`
        )
        for (const vm of vms) {
          const result = yield* engine.checkFile(file, { vm })
          assert.strictEqual(result.status, "PASS", `${vm}: ${result.counterexamples[0]?.message}`)
        }
      }).pipe(Effect.scoped)
    )
  }

  it.effect("runs the default function the entry holds after its module ran", () =>
    Effect.gen(function* reassignedEntry() {
      const { write, engine } = yield* project
      yield* write("empty.ts", "export {}")
      const file = yield* write(
        "main.ts",
        'import "./empty"\nexport default function model(c: any) {}\n(model as any) = (c: any) => c.assert(false, "bad")'
      )
      for (const vm of vms) {
        const result = yield* engine.checkFile(file, { vm })
        assert.strictEqual(result.counterexamples[0]?.message, "bad", vm)
      }
    }).pipe(Effect.scoped)
  )

  it.effect("exports neither of two variables that star exports supply under one name", () =>
    Effect.gen(function* conflictingStars() {
      const { write, engine } = yield* project
      yield* write("a.ts", "export function model() {}\nexport const own = 1")
      yield* write("b.ts", 'export function model(c: any) { c.assert(false, "bad") }')
      const main = yield* write("main.ts", 'export * from "./a"\nexport * from "./b"')
      const entry = yield* Effect.flip(engine.checkFile(main))
      assert.strictEqual(entry._tag, "MissingModelExportError")
      assert.include(entry.message, "More than one `export *` supplies `model`")

      const file = yield* write("use.ts", 'const x: number = 1; import { model } from "./main"\nexport default model')
      const named = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(named, UnsupportedImportError)
      assert.include(named.message, 'gets "model" from more than one `export *`')
      assert.deepStrictEqual(named.location, { file, line: 1, column: 21 })

      yield* write(
        "use.ts",
        'import * as ns from "./main"\nexport default (c: any) => c.assert(!("model" in ns), "has it")'
      )
      assert.strictEqual((yield* engine.checkFile(file)).status, "PASS")

      // The same variable by two routes is no conflict, and a name of its own wins.
      yield* write("b.ts", 'export * from "./a"\nexport const other = 1')
      assert.strictEqual((yield* engine.checkFile(main)).status, "PASS")
      yield* write("b.ts", 'export function model(c: any) { c.assert(false, "bad") }')
      yield* write("main.ts", 'export * from "./b"\nexport * from "./a"\nexport { model } from "./b"')
      assert.strictEqual((yield* engine.checkFile(main)).counterexamples[0]?.message, "bad")
    }).pipe(Effect.scoped)
  )

  it.effect("refuses a namespace whose names JavaScript engines disagree on", () =>
    Effect.gen(function* nestedStars() {
      const { write, engine } = yield* project
      yield* write("a.ts", 'export function run(c: any) { c.assert(false, "bad") }\nexport const other = 1')
      yield* write("b.ts", "export function run() {}")
      yield* write("all.ts", 'export * from "./a"\nexport * from "./b"')
      yield* write("ops.ts", 'export * from "./all"\nexport * from "./a"')
      const loop = "export default (c: any) => { for (const run of Object.values(ops) as any[]) run?.(c) }"
      const file = yield* write("main.ts", `import * as ops from "./ops"\n${loop}`)
      for (const vm of vms) {
        const error = yield* Effect.flip(engine.checkFile(file, { vm }))
        assert.instanceOf(error, UnsupportedImportError)
        assert.include(error.message, 'gets "run" from more than one `export *`, through another file')
        assert.deepStrictEqual(error.location, { file, line: 1, column: 0 })
      }

      yield* write("main.ts", `import { ops } from "./barrel"\n${loop}`)
      const barrel = yield* write("barrel.ts", 'export * as ops from "./ops"')
      const passed = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(passed, UnsupportedImportError)
      assert.strictEqual(passed.location.file, barrel)

      // Importing another name, or a namespace every engine agrees on, still works.
      yield* write(
        "main.ts",
        'import { other } from "./ops"\nexport default (c: any) => c.assert(other === 1, "other")'
      )
      assert.strictEqual((yield* engine.checkFile(file)).status, "PASS")
      yield* write(
        "main.ts",
        'import * as all from "./all"\nexport default (c: any) => c.assert(Object.keys(all).join() === "other", "all")'
      )
      assert.strictEqual((yield* engine.checkFile(file)).status, "PASS")
      yield* write("ops.ts", 'export { run } from "./a"\nexport * from "./all"')
      yield* write(
        "main.ts",
        `import * as ops from "./ops"\n${loop.replace("run?.(c)", 'typeof run === "function" && run(c)')}`
      )
      assert.strictEqual((yield* engine.checkFile(file)).counterexamples[0]?.message, "bad")
    }).pipe(Effect.scoped)
  )

  it.effect("runs a re-exported model beside a local function with its name", () =>
    Effect.gen(function* reexportedEntry() {
      const { write, engine } = yield* project
      yield* write(
        "helper.ts",
        'export function run(c: any) { c.assert(false, "bad") }\nexport function model(c: any) { run(c) }'
      )
      for (const [name, reexport] of [
        ["run", 'export { run as default } from "./helper"'],
        ["model", 'export { run as model } from "./helper"'],
        ["model", 'export * from "./helper"'],
      ]) {
        const local = `function ${name}(c: any) { c.assert(true, "ok") }\n${name}({ assert() {} })\n${reexport}`
        const file = yield* write("main.ts", local)
        for (const vm of vms) {
          const result = yield* engine.checkFile(file, { vm })
          assert.strictEqual(result.counterexamples[0]?.message, "bad", `${vm}: ${reexport}`)
        }
      }
    }).pipe(Effect.scoped)
  )

  it.effect("refuses an enum member whose string comes from another file", () =>
    Effect.gen(function* importedEnumString() {
      const { write, engine } = yield* project
      const model = (name: string) =>
        `import { ${name} } from "./a"\nenum E { A = ${name} }\nexport default (c: any) => c.assert(E[2] === "A", "no")`
      yield* write("a.ts", 'export const text = "text", two = 2')
      const refused = yield* write("main.ts", model("text"))
      const error = yield* Effect.flip(engine.checkFile(refused))
      assert.include(error.message, "Write its string in the enum")
      const number = yield* write("number.ts", model("two"))
      assert.strictEqual((yield* engine.checkFile(number)).status, "PASS")
    }).pipe(Effect.scoped)
  )

  it.effect("points at an enum member that can't count on from a string", () =>
    Effect.gen(function* enumLocation() {
      const { write, engine } = yield* project
      const file = yield* write("main.ts", 'enum E {\n  A = "a", B = A,\n  C,\n}\nexport default () => E.C')
      const error = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(error, ModelSyntaxError)
      assert.include(error.message, "Give the enum member C a value")
      assert.deepStrictEqual(error.location, { file, line: 3, column: 2 })

      // An error after an edited enum on the same line keeps its column.
      const source = 'enum E { A = "q", q = A }; const n: any = null; export default () => n.boom'
      yield* write("main.ts", source)
      const located = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(located, GuestExecutionError)
      assert.deepStrictEqual(located.modelLocation, { file, line: 1, column: source.indexOf("n.boom") })
    }).pipe(Effect.scoped)
  )

  it.effect("points at the source beside a default export that needed a name", () =>
    Effect.gen(function* defaultLocations() {
      const { write, engine } = yield* project
      const file = yield* write("main.ts", 'import run from "./helper"\nexport default () => run(1)')
      for (const source of [
        "const n: any = {}; export default function (a: number) { return n.b.c }",
        "const n: any = {}; export default (a: number) => n.b.c",
        "const n: any = {}; export default ((a: number) => { const x = 1; return n.b.c }); export const z = 1",
      ]) {
        const helper = yield* write("helper.ts", source)
        for (const vm of vms) {
          const error = yield* Effect.flip(engine.checkFile(file, { vm }))
          assert.instanceOf(error, GuestExecutionError, source)
          assert.deepStrictEqual(
            error.modelLocation,
            { file: helper, line: 1, column: source.indexOf("n.b.c") },
            source
          )
        }
      }
    }).pipe(Effect.scoped)
  )

  it.effect("never resolves a trailing slash to a file", () =>
    Effect.gen(function* trailingSlash() {
      const { write, engine } = yield* project
      yield* write("area.ts", 'export const name = "sibling file"')
      yield* write("area/other.ts", "export {}")
      const file = yield* write("main.ts", 'import { name } from "./area/"\nexport default () => name')
      const error = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(error, UnsupportedImportError)
      assert.include(error.message, "Cannot resolve")
      yield* write("area/index.ts", 'export const name = "index"')
      assert.strictEqual((yield* engine.checkFile(file)).status, "PASS")
    }).pipe(Effect.scoped)
  )

  it.effect("resolves . and .. to a directory index, even beside a file with the directory's name", () =>
    Effect.gen(function* directoryImports() {
      const { write, engine } = yield* project
      yield* write("area.ts", 'export const name = "sibling file"')
      yield* write("index.ts", 'export const name = "root"')
      yield* write("area/index.ts", 'export const name = "area"')
      const body = 'export default (check: any) => check.assert(a + b === "area root", a + b)'
      for (const [here, up] of [
        [".", ".."],
        ["./", "../"],
        ["../area/.", "./.."],
      ]) {
        const source = `import { name as a } from "${here}"\nimport { name as root } from "${up}"\nconst b = " " + root\n${body}`
        const result = yield* engine.checkFile(yield* write("area/main.ts", source))
        assert.strictEqual(result.status, "PASS", `${here}: ${result.counterexamples[0]?.message}`)
      }
    }).pipe(Effect.scoped)
  )

  it.effect("refuses using in an imported file and points at it", () =>
    Effect.gen(function* importedUsing() {
      const { write, engine } = yield* project
      const helper = yield* write("helper.ts", "export function hold(lease: any) {\n  using held = lease\n}")
      const file = yield* write("main.ts", 'import { hold } from "./helper"\nexport default () => hold(null)')
      const error = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(error, ModelSyntaxError)
      assert.deepStrictEqual(error.location, { file: helper, line: 2, column: 2 })
    }).pipe(Effect.scoped)
  )

  it.effect("rejects unused runtime imports at any depth, including missing named exports", () =>
    Effect.gen(function* badImport() {
      const { write, engine } = yield* project
      const file = yield* write("main.ts", 'import { f } from "./helper"\nexport default () => f()')
      const missing = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(missing, UnsupportedImportError)
      assert.include(missing.message, "Cannot resolve")

      for (const name of ["node:fs", "zod", "postgres", "lodash"]) {
        const helper = yield* write("helper.ts", `export const f = () => 0\nimport unused from "${name}"`)
        const denied = yield* Effect.flip(engine.checkFile(file))
        assert.instanceOf(denied, UnsupportedImportError)
        assert.strictEqual(denied.specifier, name)
        assert.deepStrictEqual(denied.location, { file: helper, line: 2, column: 0 })
        assert.include(denied.message, "check.maybe()")
        assert.include(denied.message, "check.choose()")
      }

      yield* write("helper.ts", "export const other = 1")
      const noBinding = yield* Effect.flip(engine.checkFile(file))
      assert.instanceOf(noBinding, UnsupportedImportError)
      assert.include(noBinding.message, 'no export named "f"')
    }).pipe(Effect.scoped)
  )
})
