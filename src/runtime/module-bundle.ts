import { Effect } from "effect"
import { transform } from "sucrase"

import type { ModuleSourceMap } from "./model-factory.ts"
import { parseModelModule, syntaxError } from "./model-module.ts"
import type { ModelModule, ModelModules, ModuleRequest } from "./model-module.ts"
import type { ModelSyntaxError } from "./model-syntax-error.ts"
import { strippedColumnsOf } from "./source-map-columns.ts"
import { UnsupportedImportError } from "./unsupported-import-error.ts"

interface LinkedModule {
  readonly id: number
  readonly exports: Set<string>
  readonly module: ModelModule
  readonly imports: ImportBinding[]
}

interface ImportBinding {
  readonly request: ModuleRequest
  readonly dependency: LinkedModule
}

const linkError = (request: ModuleRequest, message: string): UnsupportedImportError =>
  new UnsupportedImportError({ message, location: request.location, specifier: request.specifier })

// Resolve re-exports to a fixed point before validating any named import. A cycle may
// have discovered a module before reaching the other side of its export-star chain.
const linkExports = Effect.fnUntraced(function* linkExports(modules: readonly LinkedModule[]) {
  let changed = true
  while (changed) {
    changed = false
    for (const module of modules) {
      for (const { request, dependency } of module.imports) {
        if (!request.star) continue
        for (const name of dependency.exports) {
          if (name !== "default" && !module.exports.has(name)) {
            module.exports.add(name)
            changed = true
          }
        }
      }
    }
  }
  for (const module of modules) {
    for (const { request, dependency } of module.imports) {
      for (const name of request.names) {
        if (!dependency.exports.has(name)) {
          return yield* linkError(
            request,
            `"${request.specifier}" has no export named "${name}". Check its named and default exports.`
          )
        }
      }
    }
  }
})

const lowerImports = (module: ModelModule) => {
  const result = transform(module.js, {
    transforms: ["imports"],
    disableESTransforms: true,
    filePath: "model.ts",
    sourceMapOptions: { compiledFilename: "model.js" },
  })

  return { code: result.code, columns: strippedColumnsOf(result.sourceMap?.mappings ?? "", result.code, module.js) }
}

export const bundleModules = Effect.fnUntraced(function* bundleModules(
  entry: ModelModule,
  files: ModelModules,
  guards: string
) {
  const linked = new Map<string, LinkedModule>()
  const order: LinkedModule[] = []
  const backEdges = new Set<LinkedModule>()

  const visit = (
    file: string,
    module: ModelModule
  ): Effect.Effect<LinkedModule, ModelSyntaxError | UnsupportedImportError> =>
    Effect.gen(function* visitModule() {
      const current: LinkedModule = { id: linked.size, module, exports: new Set(module.exports), imports: [] }
      linked.set(file, current)

      for (const request of module.requests) {
        const target = yield* files.resolve(file, request)
        let dependency = linked.get(target.path)
        if (dependency === undefined) {
          dependency = yield* visit(target.path, yield* parseModelModule(target.source, target.path))
        } else if (!order.includes(dependency)) {
          backEdges.add(dependency)
        }
        current.imports.push({ request, dependency })
      }

      order.push(current)
      return current
    })

  const root = yield* visit(files.entry, entry)
  yield* linkExports(order)
  // Every import captures the same namespace object, even across a back edge.
  // Sucrase writes exported values into it and reads imported bindings on demand.
  const parts = [`function(${guards}) {`, `const modules = [${order.map(() => "{}").join(",")}];`]
  // A back edge to the entry can invoke the model during cleanup or with
  // pending operands. This also covers self-imports and re-export chains.
  if (guards && backEdges.has(root)) parts.push(`${guards}.reentrant();`)
  for (const target of backEdges) {
    parts.push(
      `Object.defineProperty(modules[${target.id}], "__esModule", { value: true });`,
      `for (const name of ${JSON.stringify([...target.exports])}) {`,
      `  Object.defineProperty(modules[${target.id}], name, { configurable: true, enumerable: true,`,
      '    get() { throw new ReferenceError("Circular import read before initialization: " + name) },',
      "    set(value) { Object.defineProperty(this, name, { value, configurable: true, enumerable: true, writable: true }) }",
      "  });",
      "}"
    )
  }
  const maps: ModuleSourceMap[] = []
  let lineOffset = parts.length
  for (const { id, module, imports } of order) {
    const file = module.file ?? files.entry
    const { code, columns } = yield* Effect.try({
      try: () => lowerImports(module),
      catch: (cause) => syntaxError(cause, file),
    })

    const table = imports
      .map(({ request, dependency }) => `[${JSON.stringify(request.specifier)}]: modules[${dependency.id}]`)
      .join(", ")
    const lines = code.split("\n").length
    const offset = lineOffset + 1
    parts.push("(function(exports, require) {", code, `})(modules[${id}], name => ({${table}})[name]);`)
    maps.push({ file, offset, lines, columns, strippedColumns: module.strippedColumns })
    lineOffset = offset + lines + 1
  }
  const name = root.exports.has("default") ? "default" : "model"
  parts.push(`return modules[${root.id}][${JSON.stringify(name)}];`, "}")

  return {
    source: parts.join("\n"),
    lineOffset: maps.at(-1)?.offset ?? 1,
    modules: maps,
    hasEntry: root.exports.has(name),
  }
})
