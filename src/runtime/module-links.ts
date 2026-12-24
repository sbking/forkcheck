import { declaredNames, exportedName } from "./model-module.ts"
import type { ModelModule, ModuleRequest } from "./model-module.ts"
import { UnsupportedImportError } from "./unsupported-import-error.ts"

export interface LinkedModule {
  readonly id: number
  readonly module: ModelModule
  /** The local name of an `export default` expression, which has none of its own. */
  readonly defaultName: string
  readonly dependencies: Map<ModuleRequest, LinkedModule>
}

/** A variable in the module that declares it, or another module's whole namespace. */
export type Target =
  | { readonly kind: "variable"; readonly module: LinkedModule; readonly name: string }
  | { readonly kind: "namespace"; readonly module: LinkedModule }

type Source = Target | { readonly kind: "import"; readonly module: LinkedModule; readonly name: string }

interface ExportTable {
  readonly names: ReadonlyMap<string, Source>
  readonly stars: readonly LinkedModule[]
}

const importNames = (node: ModuleRequest["node"]): string[] => {
  if (node.type === "ImportDeclaration") {
    return node.specifiers.flatMap((item) => {
      if (item.type === "ImportSpecifier") return [exportedName(item.imported)]
      return item.type === "ImportDefaultSpecifier" ? ["default"] : []
    })
  }

  return node.type === "ExportNamedDeclaration" ? node.specifiers.map(({ local }) => exportedName(local)) : []
}

const importsNamespace = (node: ModuleRequest["node"]): boolean =>
  node.type === "ExportAllDeclaration"
    ? Boolean(node.exported)
    : node.type === "ImportDeclaration" && node.specifiers.some(({ type }) => type === "ImportNamespaceSpecifier")

const importSources = ({ dependencies }: LinkedModule): Map<string, Source> => {
  const sources = new Map<string, Source>()

  for (const [{ node }, dependency] of dependencies) {
    if (node.type !== "ImportDeclaration") continue

    for (const item of node.specifiers) {
      sources.set(
        item.local.name,
        item.type === "ImportNamespaceSpecifier"
          ? { kind: "namespace", module: dependency }
          : {
              kind: "import",
              module: dependency,
              name: item.type === "ImportSpecifier" ? exportedName(item.imported) : "default",
            }
      )
    }
  }

  return sources
}

const exportTable = (linked: LinkedModule): ExportTable => {
  const { module, dependencies, defaultName } = linked
  const imports = importSources(linked)
  const names = new Map<string, Source>()
  const stars: LinkedModule[] = []
  const variable = (name: string): Source => ({ kind: "variable", module: linked, name })

  for (const [{ node }, dependency] of dependencies) {
    if (node.type === "ExportAllDeclaration") {
      if (node.exported) names.set(exportedName(node.exported), { kind: "namespace", module: dependency })
      else stars.push(dependency)
    } else if (node.type === "ExportNamedDeclaration") {
      for (const { exported, local } of node.specifiers) {
        names.set(exportedName(exported), { kind: "import", module: dependency, name: exportedName(local) })
      }
    }
  }

  for (const node of module.program.body) {
    if (node.type === "ExportDefaultDeclaration") {
      const { declaration } = node
      const declared = declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration"
      names.set("default", variable(declared && declaration.id ? declaration.id.name : defaultName))
    } else if (node.type === "ExportNamedDeclaration" && !node.source) {
      for (const { exported, local } of node.specifiers) {
        // Exporting an imported name passes on the other module's variable.
        const name = exportedName(local)
        names.set(exportedName(exported), imports.get(name) ?? variable(name))
      }
      for (const name of node.declaration ? declaredNames(node.declaration) : []) names.set(name, variable(name))
    }
  }

  return { names, stars }
}

const sameTarget = (left: Target, right: Target) =>
  left.module === right.module &&
  left.kind === right.kind &&
  (left.kind !== "variable" || right.kind !== "variable" || left.name === right.name)

/**
 * Resolves every export to the variable behind it, following the rules in the JavaScript specification. Two
 * `export *` lines that supply different variables under one name export neither.
 */
export const linkModules = (modules: readonly LinkedModule[]) => {
  const tables = new Map(modules.map((module) => [module, exportTable(module)]))

  const resolve = (module: LinkedModule, name: string, seen = new Set<string>()): Target | "conflict" | undefined => {
    const key = `${module.id}:${name}`
    if (seen.has(key)) return undefined
    seen.add(key)

    const table = tables.get(module)
    const own = table?.names.get(name)
    if (own !== undefined) return own.kind === "import" ? resolve(own.module, own.name, seen) : own
    if (name === "default") return undefined

    let found: Target | undefined
    for (const star of table?.stars ?? []) {
      const target = resolve(star, name, seen)
      if (target === "conflict" || (target && found && !sameTarget(target, found))) return "conflict"
      found ??= target
    }
    return found
  }

  /**
   * What Node lists in a namespace. It settles each `export *` on its own, so a conflict inside one barrel doesn't reach
   * the next, where the specification and other engines let it.
   */
  const listedByNode = (module: LinkedModule, name: string, seen = new Set<LinkedModule>()): Target | undefined => {
    const table = tables.get(module)
    if (seen.has(module) || table?.names.has(name)) {
      const target = resolve(module, name)
      return target === "conflict" ? undefined : target
    }

    const targets = (table?.stars ?? []).flatMap((star) => listedByNode(star, name, new Set([...seen, module])) ?? [])
    const [first] = targets
    return first && targets.every((target) => sameTarget(target, first)) ? first : undefined
  }

  const namesOf = (module: LinkedModule, seen = new Set<LinkedModule>()): string[] => {
    if (seen.has(module)) return []
    seen.add(module)
    const table = tables.get(module)
    const passed = (table?.stars ?? []).flatMap((star) => namesOf(star, seen)).filter((name) => name !== "default")
    return [...(table?.names.keys() ?? []), ...passed]
  }

  /** What a namespace holds, in the order JavaScript lists it. */
  const namespace = (module: LinkedModule): [string, Target][] =>
    [...new Set(namesOf(module))].sort().flatMap((name): [string, Target][] => {
      const target = resolve(module, name)
      return target === undefined || target === "conflict" ? [] : [[name, target]]
    })

  const invalidImport = (): UnsupportedImportError | undefined => {
    for (const { dependencies } of modules) {
      for (const [{ specifier, location, node }, dependency] of dependencies) {
        const disputed = importsNamespace(node)
          ? namesOf(dependency).find(
              (name) => resolve(dependency, name) === "conflict" && listedByNode(dependency, name) !== undefined
            )
          : undefined

        if (disputed !== undefined) {
          return new UnsupportedImportError({
            specifier,
            location,
            message:
              `"${specifier}" gets "${disputed}" from more than one \`export *\`, through another file that does too. ` +
              "JavaScript engines disagree on whether `import * as` includes such a name. Export the one you want by name.",
          })
        }

        for (const name of importNames(node)) {
          const target = resolve(dependency, name)
          if (target !== undefined && target !== "conflict") continue

          return new UnsupportedImportError({
            specifier,
            location,
            message:
              target === "conflict"
                ? `"${specifier}" gets "${name}" from more than one \`export *\`, so JavaScript exports neither. Export the one you want by name.`
                : `"${specifier}" has no export named "${name}". Check its named and default exports.`,
          })
        }
      }
    }
    return undefined
  }

  return { resolve, namespace, invalidImport }
}
