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
  readonly exports: ReadonlySet<string>
}

interface ImportBinding {
  readonly request: ModuleRequest
  readonly dependency: LinkedModule
}

const linkError = (request: ModuleRequest, message: string): UnsupportedImportError =>
  new UnsupportedImportError({ message, location: request.location, specifier: request.specifier })

const linkExports = Effect.fnUntraced(function* linkExports(module: ModelModule, imports: readonly ImportBinding[]) {
  const names = new Set(module.exports)

  for (const { request, dependency } of imports) {
    for (const name of request.names) {
      if (!dependency.exports.has(name)) {
        return yield* linkError(
          request,
          `"${request.specifier}" has no export named "${name}". Check its named and default exports.`
        )
      }
    }

    if (request.star) {
      for (const name of dependency.exports) {
        if (name !== "default") {
          names.add(name)
        }
      }
    }
  }

  return names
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

const displayPath = (file: string, entry: string): string => {
  const directory = entry.slice(0, Math.max(entry.lastIndexOf("/"), entry.lastIndexOf("\\")) + 1)

  return file.startsWith(directory) ? file.slice(directory.length) : file
}

export const bundleModules = Effect.fnUntraced(function* bundleModules(entry: ModelModule, files: ModelModules) {
  const linked = new Map<string, LinkedModule>()
  const maps: ModuleSourceMap[] = []
  const parts = ["function() {", "const modules = [];"]
  let lineOffset = parts.length

  const visit = (
    file: string,
    module: ModelModule,
    path: readonly string[]
  ): Effect.Effect<LinkedModule, ModelSyntaxError | UnsupportedImportError> =>
    Effect.gen(function* visitModule() {
      const imports: ImportBinding[] = []

      for (const request of module.requests) {
        const target = yield* files.resolve(file, request)
        const cycleStart = path.indexOf(target.path)

        if (cycleStart !== -1) {
          const cycle = [...path.slice(cycleStart), target.path].map((name) => displayPath(name, files.entry))

          return yield* linkError(
            request,
            `Circular relative import: ${cycle.join(" -> ")}. Move shared pure helpers into a separate module.`
          )
        }

        let dependency = linked.get(target.path)

        if (dependency === undefined) {
          const parsed = yield* parseModelModule(target.source, target.path)
          dependency = yield* visit(target.path, parsed, [...path, target.path])
        }

        imports.push({ request, dependency })
      }

      const names = yield* linkExports(module, imports)

      const { code, columns } = yield* Effect.try({
        try: () => lowerImports(module),
        catch: (cause) => syntaxError(cause, file),
      })

      const id = linked.size

      const table = imports
        .map(({ request, dependency }) => `[${JSON.stringify(request.specifier)}]: modules[${dependency.id}]`)
        .join(", ")

      const lines = code.split("\n").length
      const offset = lineOffset + 1

      parts.push(
        `modules[${id}] = (function(exports, require) {`,
        code,
        `;return exports;`,
        `})({}, name => ({${table}})[name]);`
      )
      maps.push({ file, offset, lines, columns, strippedColumns: module.strippedColumns })
      lineOffset = offset + lines + 2

      const result = { id, exports: names }
      linked.set(file, result)

      return result
    })

  const root = yield* visit(files.entry, entry, [files.entry])
  const name = root.exports.has("default") ? "default" : "model"
  parts.push(`return modules[${root.id}][${JSON.stringify(name)}];`, "}")

  return {
    source: parts.join("\n"),
    lineOffset: maps.at(-1)?.offset ?? 1,
    modules: maps,
    hasEntry: root.exports.has(name),
  }
})
