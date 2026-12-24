import { assert, describe, layer } from "@effect/vitest"
import { Effect, Predicate, Schema } from "effect"

import { ForkScriptVm } from "../src/runtime/forkscript-vm.ts"
import { TypeScriptStripper } from "../src/runtime/typescript-stripper.ts"
import { failureOf } from "./failure-of.ts"

const InstrumentedRun = Schema.Struct({ log: Schema.Array(Schema.Unknown), result: Schema.Unknown })

const decodeInstrumentedRun = Schema.decodeUnknownEffect(InstrumentedRun)

const CALL_LINE = /__at\((?<line>\d+)\)/u

const runFactory = (factorySource: string, argument: string) =>
  Effect.gen(function* executeFactory() {
    const vm = yield* ForkScriptVm

    return yield* vm.execute(`const entry = (${factorySource})();\nreturn entry(${argument})`)
  })

layer(TypeScriptStripper.layer)("TypeScriptStripper", (it) => {
  it.effect("strips types, keeps modern syntax and line numbers", () =>
    Effect.gen(function* stripsTypesKeepsModern() {
      const stripper = yield* TypeScriptStripper

      const source = [
        "type Pair = readonly [number, number]",
        "interface Box { readonly value?: number }",
        "const box: Box = { value: 2 }",
        "const pair = [1, box.value ?? 0] as Pair satisfies Pair",
        "class Counter { #count: number = 0; tick(): number { return ++this.#count } }",
        "export const total = pair[0]! + pair[1]",
      ].join("\n")

      const js = yield* stripper.strip(source)
      assert.strictEqual(js.split("\n").length, source.split("\n").length)
      assert.include(js, "box.value ?? 0")
      assert.include(js, "#count = 0")
      assert.notInclude(js, "interface")
      assert.notInclude(js, "satisfies")
    })
  )

  it.effect("reports syntax errors with the source location", () =>
    Effect.gen(function* reportsSyntaxErrorsWith() {
      const stripper = yield* TypeScriptStripper
      const error = yield* failureOf(stripper.strip("const ok = 1\nconst = 2"))
      assert.strictEqual(error._tag, "ModelSyntaxError")
      assert.strictEqual(error.location?.line, 2)
    })
  )

  it.effect("rejects runtime imports but allows type-only ones", () =>
    Effect.gen(function* rejectsRuntimeImportsBut() {
      const stripper = yield* TypeScriptStripper

      const typeOnly = yield* stripper.modelFactory(
        "import type { CheckAPI } from 'forkcheck'\n" +
          "import { type Other } from './other.ts'\n" +
          "export default function model(m: CheckAPI, o?: Other) { return [m, o] }"
      )

      assert.strictEqual(typeOnly.entryName, "model")
      assert.notInclude(typeOnly.source, "import")

      const runtime = yield* failureOf(
        stripper.modelFactory(
          "// header\nimport { readFile } from 'node:fs'\nexport default function model() { return readFile }"
        )
      )

      assert.strictEqual(runtime._tag, "UnsupportedImportError")
      assert.strictEqual(
        Predicate.isTagged(runtime, "UnsupportedImportError") ? runtime.specifier : undefined,
        "node:fs"
      )
      assert.strictEqual(Predicate.isTagged(runtime, "UnsupportedImportError") ? runtime.location.line : undefined, 2)

      const reexport = yield* failureOf(stripper.modelFactory("export * from './a.ts'\nexport function model() {}"))
      assert.strictEqual(reexport._tag, "UnsupportedImportError")
    })
  )

  it.effect("erases annotated type-only bindings but keeps empty and side-effect imports as runtime requests", () =>
    Effect.gen(function* inlineTypes() {
      const stripper = yield* TypeScriptStripper

      const factory = yield* stripper.modelFactory(
        [
          'import { /* types only */ type CheckAPI } from "forkcheck"',
          "export {",
          "  type Token",
          '} from "types"',
          'const namespace = "module"',
          "export default function model(check: CheckAPI) { return namespace }",
        ].join("\n")
      )

      assert.notInclude(factory.source, 'forkcheck"')
      assert.notInclude(factory.source, "from")
      assert.strictEqual(factory.entryName, "model")

      for (const request of [
        'import "node:fs"',
        'import {} from "zod"',
        'import module from "postgres"',
        'export * from "lodash"',
        'const later = () => import("./async.ts")',
        'const req = require("node:fs")',
      ]) {
        const denied = yield* failureOf(stripper.modelFactory(`${request}\nexport default () => 1`))
        assert.strictEqual(denied._tag, "UnsupportedImportError", request)
        assert.include(denied.message, "static relative imports", request)
        assert.include(denied.message, "check.maybe()", request)
      }
    })
  )

  it.effect("erases ambient namespaces and modules without adding runtime exports", () =>
    Effect.gen(function* ambientDeclarations() {
      const stripper = yield* TypeScriptStripper
      for (const declaration of [
        "declare namespace Foo { type T = number }",
        "export declare namespace Foo { const x: number }",
        "declare /* type only */ namespace Foo { interface X {} }",
        "declare module Foo { export type T = number }",
        'declare module "foo" { export type T = number }',
      ]) {
        const factory = yield* stripper.modelFactory(`${declaration}\nexport default function model() { return 42 }`)
        assert.strictEqual(factory.entryName, "model", declaration)
        assert.notInclude(factory.source, "Foo", declaration)
        assert.notInclude(factory.source, "module", declaration)
      }
    })
  )

  it.effect("rejects runtime namespaces and modules even after an unrelated declare token", () =>
    Effect.gen(function* runtimeDeclarations() {
      const stripper = yield* TypeScriptStripper
      for (const prefix of [
        "",
        "export ",
        "const declare = 1; ",
        "const declare = 1; declare\n",
        "let declare /* newline\n */ ",
        "const x = 'declare'; ",
        "/* declare */ ",
        "declare namespace Ambient { type T = number }\n",
      ]) {
        for (const keyword of ["namespace", "module"]) {
          const source = `${prefix}${keyword} Foo { export const x = 1 }\nexport default () => 1`
          const error = yield* failureOf(stripper.modelFactory(source))
          assert.strictEqual(error._tag, "ModelSyntaxError", source)
          assert.include(error.message, `TypeScript ${keyword} declarations generate runtime code`, source)
        }
      }

      const statement = "const declare = 1; declare; namespace Foo { export const x = 1 }\nexport default () => 1"
      assert.strictEqual((yield* failureOf(stripper.modelFactory(statement)))._tag, "ModelSyntaxError")
    })
  )

  it.effect("reads the words module and namespace as ordinary TypeScript", () =>
    Effect.gen(function* ordinaryWords() {
      const stripper = yield* TypeScriptStripper
      for (const source of [
        "// the module under test\nconst half = (n?: number) => n! / 2\nexport default () => half(4)! / 1",
        "const list = [4] // module\nexport default () => list[0]! / 2 / 1",
        "const module = 2\nconst current = module\ncurrent.toFixed()\nexport default () => current",
        "const namespace = 2\nlet owner = namespace\nowner.toFixed()\nexport default () => owner",
        "const module: any = { a: 2 }\nexport default () => (module as { a: number }).a",
        "declare namespace A { namespace B { type T = 1 } module C { const y: number } }\nexport default () => 2",
        "declare global { namespace D { interface X { a: 1 } } }\nexport default () => 2",
        'async function f() { return await /namespace A {/.test("x") }\nexport default () => 2',
        "const f = (module: unknown): module is { a: 1 } => true\nexport default () => (f(1) ? 2 : 0)",
        "const f = (namespace: unknown): asserts namespace is { a: 1 } => {}\nexport default () => 2",
        "const module = 4 as NonNullable<number> / 2\nexport default () => module",
      ]) {
        const factory = yield* stripper.modelFactory(source)
        const value = yield* runFactory(factory.source, "0").pipe(Effect.provide(ForkScriptVm.layer))
        assert.strictEqual(value, 2, source)
      }
    })
  )

  it.effect("still finds a runtime namespace after a non-null assertion, a division and an ambient block", () =>
    Effect.gen(function* laterNamespaces() {
      const stripper = yield* TypeScriptStripper
      for (const [prefix, line] of [
        ["const n: any = 4; const h = n! / 2; const s = 'x/'\nfunction f() {}\n", 3],
        ["declare namespace A { namespace B { type T = 1 } }\n", 2],
        ["const n = 4 as NonNullable<number> / 2\n", 2],
        ["const n = 2!! / 2\n", 2],
        ['async function g() { return await /\\d/.test("0") }\n', 2],
        ["const s = `${'}'}` as string\n", 2],
        ['declare module "pkg"\n', 2],
        ["declare global {}\n", 2],
      ] as const) {
        const source = `${prefix}namespace f { export const x = 1 }\nexport default () => 1`
        const error = yield* failureOf(stripper.modelFactory(source))
        assert.include(error.message, "TypeScript namespace declarations generate runtime code", source)
        assert.deepInclude(error, { _tag: "ModelSyntaxError", location: { line, column: 0 } }, source)
      }
    })
  )

  it.effect("refuses a module with a string name unless it is ambient", () =>
    Effect.gen(function* stringModule() {
      const stripper = yield* TypeScriptStripper
      const error = yield* failureOf(stripper.modelFactory('module "pkg" { const x = 1 }\nexport default () => 1'))
      assert.include(error.message, "TypeScript module declarations generate runtime code")
    })
  )

  it.effect("refuses using declarations wherever they appear, and keeps using as a name", () =>
    Effect.gen(function* refusesUsing() {
      const stripper = yield* TypeScriptStripper
      for (const [source, column, kind] of [
        ["using a: any = null", 0, "using"],
        ["function f() { using a = null }", 15, "using"],
        ["const f = () => { { using a = null, b = null } }", 20, "using"],
        ["for (using a of []) {}", 5, "using"],
        ["for (using a = null; false;) {}", 5, "using"],
        ["class A { static { using a = null } }", 19, "using"],
        ["class A { m(x = () => { using a = null }) {} }", 24, "using"],
        ["switch (1) { case 1: { using a = null } }", 23, "using"],
        ["async function f() { await using a = null }", 21, "await using"],
        ["async function f() { for (await using a of []) {} }", 26, "await using"],
      ] as const) {
        const error = yield* failureOf(stripper.modelFactory(`${source}\nexport default () => 1`))
        assert.strictEqual(error._tag, "ModelSyntaxError", source)
        assert.include(error.message, `can't run \`${kind}\``, source)
        assert.include(error.message, "finally", source)
        assert.deepInclude(error, { location: { line: 1, column } }, source)
      }

      const names = yield* stripper.modelFactory("let using = [1]; using = [2]; export default () => using[0]")
      assert.strictEqual(yield* runFactory(names.source, "0").pipe(Effect.provide(ForkScriptVm.layer)), 2)
    })
  )

  it.effect("requires a default export or export function model", () =>
    Effect.gen(function* requiresADefaultExport() {
      const stripper = yield* TypeScriptStripper
      const missing = yield* failureOf(stripper.modelFactory("export const helper = 1\nfunction model() {}"))
      assert.strictEqual(missing._tag, "MissingModelExportError")
      const syntax = yield* failureOf(stripper.modelFactory("export default function (m) {"))
      assert.strictEqual(syntax._tag, "ModelSyntaxError")
    })
  )

  it.effect("compiles every export shape into a factory the VM can run", () =>
    Effect.gen(function* compilesEveryExportForm() {
      const stripper = yield* TypeScriptStripper

      const cases: readonly (readonly [string, string])[] = [
        ["export default function named(n: number): number { return n + 1 }", "named"],
        ["export default function (n: number) { return n + 1 }\n(1)", "__forkcheckModel"],
        ["export default (n: number) => n + 1", "__forkcheckModel"],
        ["export const offset = 1\nexport function model(n: number) { return n + offset }", "model"],
        ["const run = (n: number) => n + 1\nexport { run as default }", "run"],
        ["function impl(n: number) { return n + 1 }\nexport { impl as model }", "impl"],
        [
          "export function model(n: number) { return n }\nexport default function preferred(n: number) { return n + 1 }",
          "preferred",
        ],
        ["const run = (n: number) => n + 1\nexport { run as default }\n;[0].forEach(() => {})", "run"],
        ["const run = (n: number) => n + 1\nexport { run as default }\n[0].forEach(() => {})", "run"],
        ["const __forkcheckModel = 0\nexport default (n: number) => n + 1 + __forkcheckModel", "__forkcheckModel_"],
        ["let run = (n: number) => n + 1; export default run; run = () => 0", "__forkcheckModel"],
        ["let run = (n: number) => n + 1\nexport default run\nrun = () => 0", "__forkcheckModel"],
      ]

      for (const [source, entryName] of cases) {
        const factory = yield* stripper.modelFactory(source)
        assert.strictEqual(factory.entryName, entryName, source)
        assert.strictEqual(factory.lineOffset, 1)
        const value = yield* runFactory(factory.source, "41").pipe(Effect.provide(ForkScriptVm.layer))
        assert.strictEqual(value, 42, source)
      }
    })
  )

  describe("call-site instrumentation", () => {
    const hook = { hook: "__at", methods: ["spawn", "yield", "step", "choose", "maybe", "assert"] }

    const fakeApi = `(() => {
      const log = []
      const methods = {
        spawn(line, name, body) { log.push(["spawn", line, name]); body() },
        yield(line, event) { log.push(["yield", line, event === undefined ? null : event]) },
        step(line, event) { log.push(["step", line, event]) },
        choose(line, label, options) { log.push(["choose", line, label]); return options[options.length - 1] },
        maybe(line, label) { log.push(["maybe", line, label]); return true },
        assert(line, condition, message) { log.push(["assert", line, condition]); if (!condition) throw new Error(message) }
      }
      const bind = (line) => {
        const bound = { __at: bind, log }
        for (const name of Object.keys(methods)) bound[name] = (...args) => methods[name](line, ...args)
        return bound
      }
      return bind(0)
    })()`

    const runInstrumented = (source: string) =>
      Effect.gen(function* executeInstrumented() {
        const stripper = yield* TypeScriptStripper
        const factory = yield* stripper.modelFactory(source, { callSiteHook: hook })
        const vm = yield* ForkScriptVm

        const run = yield* vm.execute(
          `const entry = (${factory.source})();\nconst api = ${fakeApi};\nconst result = entry(api);\n` +
            "return { log: api.log, result: result === undefined ? null : result }"
        )

        const value = yield* decodeInstrumentedRun(run).pipe(Effect.orDie)

        return { factory, value }
      }).pipe(Effect.provide(ForkScriptVm.layer))

    it.effect("tags each API call with its own line, nested calls included, keeping every line in place", () =>
      Effect.gen(function* tagsEachApiCall() {
        const source = [
          "import type { CheckAPI } from 'forkcheck'",
          "export default function model(m: CheckAPI) {",
          "  const pick: number = m.choose('n', [[1], [2]])[0] ?? m.choose('n', [[3]])[0]",
          "  m.spawn('a', () => {",
          `    m.yield(\`first \${pick}\`)`,
          "    if (m.maybe('again')) m.yield()",
          "  })",
          "  const ok = !m.maybe('flip') ? 1 : 2",
          "  const notApi = { assert: (c: boolean) => c }; notApi.assert(true)",
          "  m.assert(ok === 2, 'precedence')",
          "  return pick",
          "}",
        ].join("\n")

        const { factory, value } = yield* runInstrumented(source)
        const lines = factory.source.split("\n")
        assert.strictEqual(lines.length, source.split("\n").length + 3)
        assert.include(lines[3], "m.__at(3).choose('n', [[1], [2]])[0] ?? m.__at(3).choose('n', [[3]])[0]")
        assert.include(lines[5], `m.__at(5).yield(\`first \${pick}\`)`)
        assert.include(lines[6], "if (m.__at(6).maybe('again')) m.__at(6).yield()")
        assert.include(lines[8], "!m.__at(8).maybe('flip')")
        assert.include(lines[9], "notApi.assert(true)")
        assert.notInclude(lines[9], "__at")
        assert.deepStrictEqual(value.log, [
          ["choose", 3, "n"],
          ["spawn", 4, "a"],
          ["yield", 5, "first 2"],
          ["maybe", 6, "again"],
          ["yield", 6, null],
          ["maybe", 8, "flip"],
          ["assert", 10, true],
        ])
        assert.strictEqual(value.result, 2)
        const stripper = yield* TypeScriptStripper
        const plainLines = (yield* stripper.modelFactory(source)).source.split("\n")
        assert.deepStrictEqual(
          factory.insertions?.map(({ line }) => line),
          [3, 3, 4, 5, 6, 6, 8, 10]
        )

        for (const { column, length, line } of factory.insertions ?? []) {
          assert.strictEqual((plainLines[line] ?? "").slice(column - 1, column + 1), "m.")
          assert.strictEqual(length, `.__at(${line})`.length)
        }
      })
    )

    it.effect("keeps automatic semicolon insertion, helpers that close over the API, and other receivers intact", () =>
      Effect.gen(function* keepsAutomaticSemicolonInsertion() {
        const source = [
          "export default (api) => {",
          "  const other = { yield: () => 'other' }",
          "  const first = 1",
          "  api.step('no semicolon above')",
          "  function helper() { return api.maybe('in helper') }",
          "  const computed = api['step']",
          "  computed('computed call')",
          "  api['step']('second')",
          "  return [first, helper(), other.yield(), typeof computed]",
          "}",
        ].join("\n")

        const { factory, value } = yield* runInstrumented(source)
        assert.include(factory.source, "  api.__at(4).step('no semicolon above')")
        assert.include(factory.source, "other.yield()")
        assert.include(factory.source, "api['step']")
        assert.notInclude(factory.source, "__at(8)")
        assert.deepStrictEqual(value.log, [
          ["step", 4, "no semicolon above"],
          ["step", 0, "computed call"],
          ["step", 0, "second"],
          ["maybe", 5, "in helper"],
        ])
        assert.deepStrictEqual(value.result, [1, true, "other", "function"])
      })
    )

    it.effect("gives each call of a nested, multiline call its own line", () =>
      Effect.gen(function* givesEachCallOf() {
        const source = [
          "export default function model(m) {",
          "  m.assert(",
          "    m.maybe('ok'),",
          "    'failed'",
          "  )",
          "  m",
          "    .step(String(m.choose('pick', [1, 2])))",
          "}",
        ].join("\n")

        const { factory, value } = yield* runInstrumented(source)
        const lines = factory.source.split("\n")
        assert.strictEqual(lines[2], "  m.__at(2).assert(")
        assert.strictEqual(lines[3], "    m.__at(3).maybe('ok'),")
        assert.strictEqual(lines[6], "  m.__at(7)")
        assert.deepStrictEqual(value.log, [
          ["maybe", 3, "ok"],
          ["assert", 2, true],
          ["choose", 7, "pick"],
          ["step", 7, "2"],
        ])
      })
    )

    it.effect("instruments only references that resolve to the entry's receiver, whatever shadows its name", () =>
      Effect.gen(function* instrumentsOnlyReferencesThat() {
        const source = [
          "const helper = m => m.step('top-level helper')",
          "helper({ step: () => 1 })",
          "export default function model(m) {",
          "  const local = m => m.step('arrow parameter')",
          "  function declared(x) { var m = x; return m.step('var in a function') }",
          "  const destructured = ({ m }) => m.step('destructured parameter')",
          "  const defaulted = ([m] = [null]) => m.step('array pattern with default')",
          "  try { throw { step: () => 1 } } catch (m) { m.step('catch parameter') }",
          "  { const { a: m } = { a: { step: () => 1 } }; m.step('block const') }",
          "  for (const m of [{ step: () => 1 }]) m.step('loop head')",
          "  { class m { static step() { return 1 } }; m.step('block class') }",
          "  ;(() => { { function m() {}; m.step = () => 1; m.step('block function') } })()",
          "  const named = function m() { m.step = () => 1; return m.step('named function expression') }",
          "  switch (1) { case 1: let m = { step: () => 1 }; m.step('switch let') }",
          "  const stub = { step: () => 1 }",
          "  local(stub); declared(stub); destructured({ m: stub }); defaulted([stub]); named()",
          "  m.step('the receiver')",
          "  const later = () => m.step('closes over the receiver')",
          "  later()",
          "}",
        ].join("\n")

        const { factory, value } = yield* runInstrumented(source)
        assert.deepStrictEqual(
          factory.insertions?.map(({ line }) => line),
          [17, 18]
        )
        assert.deepStrictEqual(value.log, [
          ["step", 17, "the receiver"],
          ["step", 18, "closes over the receiver"],
        ])
      })
    )

    it.effect("marks calls through destructured methods and aliases, whatever they are renamed to", () =>
      Effect.gen(function* marksDestructuredCalls() {
        for (const [parameter, setup, call] of [
          ["{ step }", "", "step"],
          ["{ step: log, maybe }", "maybe('x')", "log"],
          ["{ 'step': log }", "", "log"],
          ["{ step } = {}", "", "step"],
          ["m", "const { step } = m", "step"],
          ["m", "let { step: log } = m", "log"],
          ["m", "const { maybe } = m; const { step } = m, other = 1", "step"],
          ["m", "const log = m.step; const again = log", "again"],
          ["m", "let c = m", "c.step"],
          ["m", "const c = m; const { step } = c", "step"],
          ["m", "", "m?.step"],
        ] as const) {
          const source = `export default (${parameter}) => {\n  ${setup}\n  const run = () => { ${call}("x") }\n  run()\n}`
          const { factory, value } = yield* runInstrumented(source)
          assert.deepStrictEqual(value.log.at(-1), ["step", 3, "x"], source)
          const line = factory.source.split("\n")[3] ?? ""
          assert.strictEqual(
            factory.originalColumn(3, line.indexOf('"x"')),
            `  const run = () => { ${call}(`.length,
            source
          )
        }

        const { value } = yield* runInstrumented(
          "export default (m) => {\n  function early() { step('x') }\n  const { step } = m\n  early()\n}"
        )
        assert.deepStrictEqual(value.log, [["step", 2, "x"]])
      })
    )

    it.effect("leaves names alone when they could stand for something else", () =>
      Effect.gen(function* leavesUnsafeNames() {
        for (const [source, log] of [
          ["export default ({ step }) => {\n  step = () => 1\n  step('x')\n}", []],
          ["export default function ({ step }) {\n  var step = () => 1\n  step('x')\n}", []],
          ["export default (m) => {\n  let { step } = m\n  step = () => 1\n  step('x')\n}", []],
          ["export default ({ step }) => {\n  const f = (step) => step('x')\n  f(() => 1)\n}", []],
          ["export default ({ step }) => {\n  for (step of [() => 1]) step('x')\n}", []],
          ["export default (m) => {\n  const ctx = { m }\n  ctx.m.step('x')\n}", [["step", 0, "x"]]],
          ["export default ({ log, ...rest }) => {\n  rest.step('x')\n}", [["step", 0, "x"]]],
          ["const helper = ({ step }) => step('x')\nexport default (m) => {\n  helper(m)\n}", [["step", 0, "x"]]],
        ] as const) {
          const { factory, value } = yield* runInstrumented(source)
          assert.deepStrictEqual(value.log, log, source)
          assert.notMatch(factory.source, /__(?:at|forkcheckAt\d+)\(/u, source)
        }
      })
    )

    it.effect("finds the receiver of every default export shape, keeping lines, parentheses and columns", () =>
      Effect.gen(function* findsTheReceiverOf() {
        const cases: readonly { readonly source: string; readonly entry: string; readonly call: string }[] = [
          { source: "export default (m => m.step('x'))", entry: "__forkcheckModel", call: "m.__at(1).step('x')" },
          {
            source: "export default ((m: { step(e: string): void }) => {\n  m.step('x')\n})",
            entry: "__forkcheckModel",
            call: "m.__at(2).step('x')",
          },
          {
            source:
              "const myModel = (m: unknown & { step(e: string): void }) => {\n  m.step('x')\n}\nexport default myModel",
            entry: "__forkcheckModel",
            call: "m.__at(2).step('x')",
          },
          {
            source: "const model = (m) => {\n  m.step('x')\n}\nconst chosen = model\nexport default chosen",
            entry: "__forkcheckModel",
            call: "m.__at(2).step('x')",
          },
          {
            source: "export default\nfunction model(m) {\n  m.step('x')\n}",
            entry: "model",
            call: "m.__at(3).step('x')",
          },
          {
            source: "export {\n  run as default\n}\nfunction run(m) { m.step('x') }",
            entry: "run",
            call: "m.__at(4).step",
          },
          {
            source: "let run = (m) => {\n  m.step('x')\n}\nexport default run\nrun = (m) => m.step('swapped')",
            entry: "__forkcheckModel",
            call: "m.__at(2).step('x')",
          },
        ]

        for (const { call, entry, source } of cases) {
          const { factory, value } = yield* runInstrumented(source)
          assert.strictEqual(factory.entryName, entry, source)
          assert.include(factory.source, call, source)
          assert.strictEqual(factory.source.split("\n").length, source.split("\n").length + 3, source)
          const line = Number(CALL_LINE.exec(call)?.groups?.line)
          assert.deepStrictEqual(value.log, [["step", line, "x"]], source)
        }
      })
    )

    it.effect("instruments nothing without the option or a receiver parameter, and maps columns back", () =>
      Effect.gen(function* instrumentsNothingWithoutThe() {
        const stripper = yield* TypeScriptStripper
        const source = "export default function model(m) {\n  m.step('x'); return m.yield()\n}"
        const plain = yield* stripper.modelFactory(source)
        assert.notInclude(plain.source, "__at")
        assert.isUndefined(plain.insertions)

        const noReceiver = yield* stripper.modelFactory("export default function model() {\n  m.step('x')\n}", {
          callSiteHook: hook,
        })

        assert.notInclude(noReceiver.source, "__at")

        const instrumented = yield* stripper.modelFactory(source, { callSiteHook: hook })
        const line = instrumented.source.split("\n")[2] ?? ""
        assert.strictEqual(line, "  m.__at(2).step('x'); return m.__at(2).yield()")
        const yieldColumn = line.indexOf("yield")
        assert.strictEqual(instrumented.originalColumn(2, yieldColumn), "  m.step('x'); return m.".length)
        assert.strictEqual(instrumented.originalColumn(2, line.indexOf("__at")), 3)
        assert.strictEqual(instrumented.originalColumn(2, 0), 0)
        assert.strictEqual(instrumented.originalColumn(1, 7), 7)
      })
    )

    it.effect("maps compiled columns back through stripped types, export rewriting and instrumentation", () =>
      Effect.gen(function* mapsCompiledColumnsBack() {
        const stripper = yield* TypeScriptStripper

        const cases = [
          "export default function model(m: Api): void {\n  const a: number = 1; m.step('x' as string); const s: any = null; s.x\n}",
          "type Api = { step(e: string): void }; export default (m: Api) => { m.step('x'); const s: Api | null = null; s!.x }",
          "export default (m: { step(e: string): void }) => m.step(<string>'x') ?? (null as any).x",
        ]

        for (const source of cases) {
          const factory = yield* stripper.modelFactory(source, { callSiteHook: hook })
          const sourceLines = source.split("\n")
          const lineNumber = sourceLines.findIndex((text) => text.includes(".x")) + 1
          const compiled = factory.source.split("\n")[lineNumber] ?? ""

          for (const token of ["step", "'x'", ".x"]) {
            const original = (sourceLines[lineNumber - 1] ?? "").lastIndexOf(token)
            const column = factory.originalColumn(lineNumber, compiled.lastIndexOf(token))
            assert.strictEqual(column, original, `${token} in ${source}`)
          }
        }
      })
    )

    it.effect("reports import and syntax errors at the column of the source the user wrote", () =>
      Effect.gen(function* reportsImportAndSyntax() {
        const stripper = yield* TypeScriptStripper

        const imported =
          "type T = number; const n: T = 1; import { readFile } from 'node:fs'\nexport default () => [n, readFile]"

        const error = yield* failureOf(stripper.modelFactory(imported))
        assert.strictEqual(error._tag, "UnsupportedImportError")
        assert.deepStrictEqual(Predicate.isTagged(error, "UnsupportedImportError") ? error.location : undefined, {
          line: 1,
          column: imported.indexOf("import"),
        })
      })
    )
  })
})
