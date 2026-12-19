import { Effect, FileSystem, Path, Schema } from "effect"

import { TypeScriptStripper } from "../src/runtime/typescript-stripper.ts"

export const guestBundleUrl = new URL("../src/guest/search.guest.bundle.ts", import.meta.url)

export const guestEngineModules = ["encoding", "effects", "kernel", "explore", "inspect", "expand"] as const

export type GuestEngineModule = (typeof guestEngineModules)[number]

export const guestModuleUrl = (name: GuestEngineModule): URL =>
  new URL(`../src/guest/search/${name}.ts`, import.meta.url)

export const modelSourceFiles = [
  ["exampleSource", "example.forkcheck"],
  ["fencingLockBuggySource", "fencing-lock.buggy"],
  ["fencingLockFixedSource", "fencing-lock.fixed"],
  ["tokenRefreshBuggySource", "token-refresh.buggy"],
  ["tokenRefreshFixedSource", "token-refresh.fixed"],
  ["optimisticUiBuggySource", "optimistic-ui.buggy"],
  ["optimisticUiFixedSource", "optimistic-ui.fixed"],
  ["cacheStampedeBuggySource", "cache-stampede.buggy"],
  ["cacheStampedeFixedSource", "cache-stampede.fixed"],
  ["webhookSagaBuggySource", "webhook-saga.buggy"],
  ["webhookSagaFixedSource", "webhook-saga.fixed"],
  ["outboxRelayBuggySource", "outbox-relay.buggy"],
  ["outboxRelayFixedSource", "outbox-relay.fixed"],
  ["childCancelBuggySource", "child-cancel.buggy"],
  ["childCancelFixedSource", "child-cancel.fixed"],
  ["bankTransferBuggySource", "bank-transfer.buggy"],
  ["bankTransferFixedSource", "bank-transfer.fixed"],
] as const

export const modelSourceUrl = (file: string): URL => new URL(`../src/guest/models/${file}.ts`, import.meta.url)

export const guestEntryNames = ["explore", "inspectPath", "expandPrefix"] as const

export class GuestBundleError extends Schema.TaggedError<GuestBundleError, { readonly brand: unique symbol }>()(
  "GuestBundleError",
  { message: Schema.String }
) {}

const relativeImportPattern =
  /^import\s+(?:type\s+)?(?:\{[\s\S]*?\}|\*\s+as\s+\w+|\w+)\s+from\s+["']\.\.?\/[^"']+["'];?$/gmu

const exportDeclarationPattern = /^export\s+(?=(?:async\s+)?function\b|const\b|let\b|class\b)/gmu

const moduleSyntax = /^\s*(?:import|export)\b/mu

const blankLinesFor = (matched: string): string => "\n".repeat(matched.split("\n").length - 1)

export interface CompiledGuestModule {
  readonly name: GuestEngineModule
  readonly startLine: number
  readonly lineCount: number
}

export interface CompiledGuestProgram {
  readonly js: string
  readonly modules: readonly CompiledGuestModule[]
}

export const stripGuestModule = Effect.fn("stripGuestModule")(function* stripGuestModule(
  name: GuestEngineModule,
  source: string
) {
  const stripper = yield* TypeScriptStripper
  const stripped = yield* stripper.strip(source)
  const withoutRelativeImports = stripped.replaceAll(relativeImportPattern, blankLinesFor)
  const js = withoutRelativeImports.replaceAll(exportDeclarationPattern, "")
  const leftover = moduleSyntax.exec(js)

  if (leftover !== null) {
    const line = js.slice(0, leftover.index).split("\n").length

    return yield* new GuestBundleError({
      message: `search/${name}.ts line ${line} is module syntax; guest modules may only import sibling guest modules or types`,
    })
  }

  return js
})

export const compileGuestProgram = Effect.fn("compileGuestProgram")(function* compileGuestProgram() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parts: string[] = []
  const modules: CompiledGuestModule[] = []
  let startLine = 1

  for (const name of guestEngineModules) {
    const file = yield* path.fromFileUrl(guestModuleUrl(name))
    const source = yield* fs.readFileString(file)
    const js = yield* stripGuestModule(name, source)
    const lineCount = js.split("\n").length
    modules.push({ name, startLine, lineCount })
    parts.push(js)
    startLine += lineCount
  }

  const js = parts.join("\n")

  for (const name of guestEntryNames) {
    if (!js.includes(`\nfunction ${name}(`) && !js.startsWith(`function ${name}(`)) {
      return yield* new GuestBundleError({ message: `The guest engine has no top-level function ${name}` })
    }
  }

  return { js, modules } satisfies CompiledGuestProgram
})

export const readModelSources = Effect.fn("readModelSources")(function* readModelSources() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const entries: { readonly name: string; readonly file: string; readonly source: string }[] = []

  for (const [name, file] of modelSourceFiles) {
    const fullPath = yield* path.fromFileUrl(modelSourceUrl(file))
    const source = yield* fs.readFileString(fullPath)
    entries.push({ name, file, source })
  }

  return entries
})

export const renderGuestBundle = (
  compiled: CompiledGuestProgram,
  models: readonly { readonly name: string; readonly file: string; readonly source: string }[]
): string => {
  const modelExports = models.flatMap(({ file, name, source }) => [
    "",
    `/** \`src/guest/models/${file}.ts\`, as typechecked and loaded by ForkCheck. */`,
    `export const ${name}: string = ${JSON.stringify(source)}`,
  ])

  return [
    "// Generated by scripts/build-guest.ts from src/guest/search/*.ts and src/guest/models/*.ts: do not edit.",
    "// Regenerate with `pnpm run build:guest`.",
    "",
    "/**",
    " * The guest engine as plain JavaScript, assembled deterministically from `src/guest/search/*.ts`, plus the",
    " * canonical concurrency models from `src/guest/models/*.ts`. String literals, so every host build (Node, Vitest,",
    " * SSR, minified browser bundles and workers) ships them byte for byte.",
    " */",
    `export const searchGuestSource: string = ${JSON.stringify(compiled.js)}`,
    "",
    `export const searchGuestModules = ${JSON.stringify(compiled.modules)} as const`,
    ...modelExports,
    "",
  ].join("\n")
}

export const expectedGuestBundle = Effect.gen(function* expectedGuestBundle() {
  const compiled = yield* compileGuestProgram()
  const models = yield* readModelSources()

  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const guideFile = yield* path.fromFileUrl(new URL("../skills/forkcheck/SKILL.md", import.meta.url))
  const guide = yield* fs.readFileString(guideFile)

  return `${renderGuestBundle(compiled, models)}\nexport const agentGuide: string = ${JSON.stringify(guide)}\n`
})
