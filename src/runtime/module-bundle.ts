import type { AnyNode } from "acorn"
import { Effect } from "effect"
import { transform } from "sucrase"

import type { CallSiteInsertion } from "./call-site-insertion.ts"
import { childrenOf, reassignedNamesIn } from "./call-site-instrumentation.ts"
import type { Edit } from "./call-site-instrumentation.ts"
import { bindDefault, freshName, insertionAt } from "./default-binding.ts"
import type { ModuleSourceMap } from "./model-factory.ts"
import { applyEdits, blank, blankStatement, parseModelModule, syntaxError } from "./model-module.ts"
import type { ModelModule, ModelModules } from "./model-module.ts"
import type { ModelSyntaxError } from "./model-syntax-error.ts"
import { linkModules } from "./module-links.ts"
import type { LinkedModule } from "./module-links.ts"
import { strippedColumnsOf } from "./source-map-columns.ts"
import { StrippedColumn } from "./stripped-column.ts"
import type { UnsupportedImportError } from "./unsupported-import-error.ts"

interface Edits {
  readonly edits: readonly Edit[]
  readonly insertions: readonly CallSiteInsertion[]
}

/**
 * Keeps `run?.()` and a tagged template from passing the namespace as `this`, which reading `run` from it would do.
 * Sucrase takes care of ordinary calls.
 */
const detachCalls = ({ js, program }: ModelModule): Edits => {
  const imported = new Set(
    program.body.flatMap((node) =>
      node.type === "ImportDeclaration" ? node.specifiers.map(({ local }) => local.name) : []
    )
  )
  const edits: Edit[] = []
  const insertions: CallSiteInsertion[] = []
  const insert = (at: number, text: string) => {
    edits.push({ start: at, end: at, text })
    insertions.push(insertionAt(js, at, text.length))
  }

  const visit = (node: AnyNode, statements: ReadonlySet<number>): void => {
    const callee =
      node.type === "CallExpression" && node.optional
        ? node.callee
        : node.type === "TaggedTemplateExpression"
          ? node.tag
          : undefined
    if (callee?.type === "Identifier" && imported.has(callee.name)) {
      // Without the semicolon, a line above that has none would call this parenthesis.
      insert(callee.start, statements.has(callee.start) ? ";(0," : "(0,")
      insert(callee.end, ")")
    }
    const children = childrenOf(node)
    const list =
      node.type === "Program" || node.type === "BlockStatement"
        ? node.body
        : node.type === "SwitchCase"
          ? node.consequent
          : undefined
    const inner = list ? new Set(list.map(({ start }) => start)) : statements
    for (const child of children) visit(child, inner)
  }
  if (imported.size > 0) visit(program, new Set())

  return { edits, insertions }
}

/** Leaves plain declarations where a module exports them, and removes what the linker has already resolved. */
const removeModuleSyntax = ({ module, defaultName }: LinkedModule): Edits => {
  const { js, program } = module
  const calls = detachCalls(module)
  const edits = [...calls.edits]
  const insertions = [...calls.insertions]

  for (const node of program.body) {
    if (node.type === "ExportDefaultDeclaration") {
      const binding = bindDefault(js, node, defaultName)
      edits.push(...binding.edits)
      insertions.push(...binding.insertions)
    } else if (node.type === "ExportNamedDeclaration" && node.declaration) {
      edits.push(blank(js, node.start, node.declaration.start))
    } else if (
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ImportDeclaration"
    ) {
      edits.push(blankStatement(js, node.start, node.end))
    }
  }

  return { edits, insertions }
}

const isAnonymousFunction = (node: ModelModule["program"]["body"][number]): boolean =>
  node.type === "ExportDefaultDeclaration" && node.declaration.type === "FunctionDeclaration" && !node.declaration.id

/** JavaScript loads imports before a module's first statement, wherever they appear, so list them ahead of it. */
const importLine = ({ module, dependencies }: LinkedModule): string =>
  [...dependencies]
    .flatMap(([{ node, specifier }, { id }]) => {
      if (node.type !== "ImportDeclaration") return []
      // The last part only makes a readable name for Sucrase's variable.
      const path = `${id}/${(specifier.split("/").at(-1) ?? "").replaceAll(/\W/gu, "")}`

      return node.specifiers.map((item) => {
        const name =
          item.type === "ImportNamespaceSpecifier"
            ? "*"
            : item.type === "ImportSpecifier"
              ? module.js.slice(item.imported.start, item.imported.end)
              : "default"

        return `import ${name === "*" ? `* as ${item.local.name}` : `{${name} as ${item.local.name}}`} from '${path}';`
      })
    })
    .join("")

/**
 * Turns each imported name into a read of the other module's namespace. Sucrase finds the names that something else
 * shadows. Its output starts with one line for the imports, which `columns` leaves out.
 */
const lowerImports = (linked: LinkedModule, body: string, namespaces: string) => {
  const js = `${importLine(linked)}\n${body}`
  const result = transform(js, {
    transforms: ["imports"],
    disableESTransforms: true,
    enableLegacyTypeScriptModuleInterop: true,
    filePath: "model.ts",
    sourceMapOptions: { compiledFilename: "model.js" },
  })
  const end = result.code.indexOf("\n")
  const imports = result.code
    .slice(0, end)
    .replaceAll(/\bvar\b/gu, "const")
    .replaceAll(/require\('(\d+)\/\w*'\)/gu, `${namespaces}[$1]`)

  return {
    imports,
    code: result.code.slice(end + 1),
    columns: strippedColumnsOf(result.sourceMap?.mappings ?? "", result.code, js)
      .filter(({ line }) => line > 1)
      .map((column) => new StrippedColumn({ ...column, line: column.line - 1 })),
  }
}

export const bundleModules = Effect.fnUntraced(function* bundleModules(
  entry: ModelModule,
  files: ModelModules,
  callSites: Edits,
  wrap: (model: string) => string,
  guards: string
) {
  const linked = new Map<string, LinkedModule>()
  const order: LinkedModule[] = []
  let entryIsImported = false

  const visit = (
    file: string,
    module: ModelModule
  ): Effect.Effect<LinkedModule, ModelSyntaxError | UnsupportedImportError> =>
    Effect.gen(function* visitModule() {
      const current: LinkedModule = {
        id: linked.size,
        module,
        defaultName: freshName("__forkcheckModel", [module.js]),
        dependencies: new Map(),
      }
      linked.set(file, current)

      for (const request of module.requests) {
        const target = yield* files.resolve(file, request)
        let dependency = linked.get(target.path)
        if (dependency === undefined) {
          dependency = yield* visit(target.path, yield* parseModelModule(target.source, target.path))
        }
        if (dependency.id === 0) entryIsImported = true
        current.dependencies.set(request, dependency)
      }

      order.push(current)
      return current
    })

  const root = yield* visit(files.entry, entry)
  const links = linkModules(order)
  const invalid = links.invalidImport()
  if (invalid !== undefined) return yield* invalid

  const prefix = freshName(
    "__forkcheckLink",
    order.map(({ module }) => module.js)
  )
  const exported = order.map((module) => ({ module, entries: links.namespace(module) }))
  const names = exported
    .toSorted((left, right) => left.module.id - right.module.id)
    .map(({ entries }) => entries.map(([name]) => name))

  // The namespaces exist, with their names in order, before any module runs. Every module then starts by pointing the
  // names that lead to its variables at them, and only after that lets the modules it depends on run. So an early read
  // sees functions already declared, and throws for a variable that isn't, as in JavaScript.
  const parts = [
    `function(${guards}) {`,
    `const ${prefix} = ${JSON.stringify(names)}.map((names) => {`,
    "  const space = Object.create(null);",
    '  for (const name of names) Object.defineProperty(space, name, { value: "", enumerable: true, configurable: true });',
    "  return Object.preventExtensions(space);",
    "});",
    `const ${prefix}Get = (id, name, configurable, get) => Object.defineProperty(${prefix}[id], name, { enumerable: true, configurable, get });`,
    // ForkScript refuses to store a value that leads back to the namespace. The getter still reads it.
    `const ${prefix}Set = (id, name, value) => { try { Object.defineProperty(${prefix}[id], name, { enumerable: true, configurable: false, writable: false, value }) } catch {} };`,
  ]
  if (order.some(({ module }) => module.program.body.some(isAnonymousFunction))) {
    parts.push(
      `const ${prefix}Name = (fn) => Object.defineProperty(fn, "name", { value: "default", configurable: true });`
    )
  }
  // Importing the entry lets something invoke the model during cleanup or with pending operands.
  if (guards && entryIsImported) parts.push(`${guards}.reentrant();`)

  const maps: ModuleSourceMap[] = []
  let line = parts.length
  for (const [index, current] of order.entries()) {
    const { module } = current
    const file = module.file ?? files.entry
    const reassigned = new Set(reassignedNamesIn(module.program))
    const { edits, insertions } = removeModuleSyntax(current)
    const sites = current === root ? callSites : { edits: [], insertions: [] }
    const { code, columns, imports } = yield* Effect.try({
      try: () => lowerImports(current, applyEdits(module.js, [...sites.edits, ...edits]), prefix),
      catch: (cause) => syntaxError(cause, file),
    })

    const getters: string[] = []
    // An anonymous default function needs a variable, but keeps the name JavaScript gives it.
    if (module.program.body.some(isAnonymousFunction)) getters.push(`${prefix}Name(${current.defaultName});`)
    const values: string[] = []
    for (const { module: owner, entries } of exported) {
      for (const [name, target] of entries) {
        if (target.module !== current) continue
        const at = `${owner.id},${JSON.stringify(name)}`
        if (target.kind === "namespace") {
          getters.push(`${prefix}Get(${at},false,()=>${prefix}[${current.id}]);`)
          continue
        }
        // A plain property is faster to read, and safe once the value can't change.
        const settles = !reassigned.has(target.name)
        getters.push(`${prefix}Get(${at},${settles},()=>${target.name});`)
        if (settles) values.push(`${prefix}Set(${at},${target.name});`)
      }
    }

    const dependencies = index === 0 ? "" : `${prefix}Run${index - 1}();`
    parts.push(
      `const ${prefix}Run${index} = function() { "use strict"; ${getters.join("")}${imports}${dependencies}`,
      code,
      `;${values.join("")}};`
    )
    const lines = code.split("\n").length
    maps.push({
      file,
      offset: line + 1,
      lines,
      columns,
      strippedColumns: module.strippedColumns,
      insertions: [...insertions, ...sites.insertions].toSorted(
        (left, right) => left.line - right.line || left.column - right.column
      ),
    })
    line += lines + 2
  }

  const name = links.resolve(root, "default") === undefined ? "model" : "default"
  const entryTarget = links.resolve(root, name)
  parts.push(
    `${prefix}Run${order.length - 1}();`,
    `return ${wrap(`${prefix}[${root.id}][${JSON.stringify(name)}]`)};`,
    "}"
  )

  return {
    source: parts.join("\n"),
    lineOffset: maps.at(-1)?.offset ?? 1,
    modules: maps,
    entry: entryTarget === undefined ? "missing" : entryTarget === "conflict" ? "conflict" : "found",
  } as const
})
