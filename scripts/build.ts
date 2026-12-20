import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect, FileSystem, Path, pipe } from "effect"
import { build } from "vite"

import { hostTypedArrays } from "./host-typed-arrays.ts"

const entries = { index: "src/index.ts", effect: "src/effect.ts", browser: "src/browser.ts", cli: "src/cli.ts" }

const program = Effect.gen(function* buildPackage() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  yield* fs.remove("node_modules/.cache/forkcheck-types", { recursive: true, force: true })

  yield* Effect.promise(() =>
    build({
      configFile: false,
      plugins: [
        hostTypedArrays,
        {
          // Let the bundler prune the Effect barrel without bundling a private
          // copy of Effect. All retained modules use the consumer's runtime.
          name: "forkcheck-effect-imports",
          resolveId(id, importer) {
            if (importer?.endsWith("/effect/dist/index.js") && id.startsWith("./") && id.endsWith(".js")) {
              return { id: "effect/" + id.slice(2, -3), external: true, moduleSideEffects: false }
            }
          },
        },
      ],
      ssr: { noExternal: true },
      build: {
        target: "node22",
        ssr: true,
        emptyOutDir: true,
        minify: true,
        rolldownOptions: {
          input: entries,
          external: (id) => id.startsWith("node:") || id.startsWith("effect/") || id === "acorn" || id === "sucrase",
          output: { format: "es", entryFileNames: "[name].js", chunkFileNames: "chunks/[name]-[hash].js" },
        },
      },
    })
  )

  const cli = yield* fs.readFileString("dist/cli.js")

  if (!cli.startsWith("#!/usr/bin/env node\n")) {
    yield* fs.writeFileString("dist/cli.js", `#!/usr/bin/env node\n${cli}`)
  }

  yield* fs.chmod("dist/cli.js", 0o755)
  const platform = yield* fs.realPath("node_modules/@effect/platform-node")

  const licenses = [
    ["forkscript", "node_modules/forkscript/LICENSE"],
    ["@effect/platform-node", path.join(platform, "LICENSE")],
    ["@effect/platform-node-shared", path.resolve(platform, "../platform-node-shared/LICENSE")],
  ] as const

  const notices = yield* pipe(
    licenses,
    Effect.forEach(([name, file]) => fs.readFileString(file).pipe(Effect.map((text) => `${name}\n\n${text.trim()}\n`)))
  )

  yield* fs.writeFileString("dist/THIRD-PARTY-NOTICES.txt", notices.join("\n"))
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
