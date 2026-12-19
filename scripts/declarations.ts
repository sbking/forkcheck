import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect, FileSystem, Path } from "effect"

import manifest from "../package.json" with { type: "json" }

const root = "node_modules/.cache/forkcheck-types"
const dependencies = Object.keys(manifest.dependencies)
const moduleReference = /(?:\bfrom\s+|\bimport\()"([^"]+)"/gu
const extension = /\.(?:ts|js)$/u

// Follow only the types reachable from the three public entry points. TypeScript preserves
// source extensions in declarations even when rewriteRelativeImportExtensions is enabled.
const program = Effect.gen(function* linkDeclarations() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const pending = new Set(["index.d.ts", "browser.d.ts", "effect.d.ts"])

  for (const file of pending) {
    const source = yield* fs.readFileString(path.join(root, file))

    const linked = source.replaceAll(moduleReference, (reference: string, specifier: string) => {
      if (dependencies.some((name) => specifier === name || specifier.startsWith(`${name}/`))) {
        return reference
      }

      const target = path.join(path.dirname(file), specifier.replace(extension, ".d.ts")).replaceAll("\\", "/")

      if (
        !specifier.startsWith(".") ||
        !extension.test(specifier) ||
        target.startsWith("../") ||
        target.includes("node_modules/")
      ) {
        throw new Error(`Private type reference in ${file}: ${specifier}`)
      }

      pending.add(target)
      return reference.replace(specifier, specifier.replace(extension, ".js"))
    })

    yield* fs.makeDirectory(path.join("dist", path.dirname(file)), { recursive: true })
    yield* fs.writeFileString(path.join("dist", file), linked)
  }
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
