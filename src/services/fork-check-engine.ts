import { Context, Effect, FileSystem, Layer, Path } from "effect"

import { ModelFileError } from "../domain/errors/model-file-error.ts"
import type { CheckOptionsInput, VmKind } from "../domain/model.ts"
import type { CheckResult } from "../domain/result.ts"
import type { ForkScriptVm } from "../runtime/forkscript-vm.ts"
import type { ModuleFile, ModuleRequest } from "../runtime/model-module.ts"
import { TypeScriptStripper } from "../runtime/typescript-stripper.ts"
import { UnsupportedImportError } from "../runtime/unsupported-import-error.ts"
import { RustRunner } from "./rust-runner.ts"
import { modelCallSites, sourceCheckOperations } from "./source-check-engine.ts"
import type { CheckError, SourceChecks } from "./source-check-engine.ts"

const candidates = (path: Path.Path, importer: string, specifier: string): readonly string[] => {
  const file = path.resolve(path.dirname(importer), specifier)

  if (file.endsWith(".js")) {
    return [file, `${file.slice(0, -3)}.ts`]
  }

  return file.endsWith(".ts")
    ? [file]
    : [`${file}.ts`, `${file}.js`, path.join(file, "index.ts"), path.join(file, "index.js")]
}

const moduleResolver = (fs: FileSystem.FileSystem, path: Path.Path) => {
  const files = new Map<string, ModuleFile>()

  return Effect.fnUntraced(function* resolve(importer: string, { specifier, location }: ModuleRequest) {
    const options = candidates(path, importer, specifier)

    const failure = (cause: Error) =>
      new UnsupportedImportError({
        specifier,
        location,
        cause,
        message: `Could not read "${specifier}" from ${importer}. ${cause.message}`,
      })

    for (const candidate of options) {
      if (!(yield* fs.exists(candidate).pipe(Effect.mapError(failure)))) {
        continue
      }

      const file = yield* fs.realPath(candidate).pipe(Effect.mapError(failure))
      const existing = files.get(file)

      if (existing !== undefined) {
        return existing
      }

      const info = yield* fs.stat(file).pipe(Effect.mapError(failure))

      if (info.type !== "File" || !(file.endsWith(".ts") || file.endsWith(".js"))) {
        continue
      }

      const source = yield* fs.readFileString(file).pipe(Effect.mapError(failure))
      const loaded = { path: file, source }
      files.set(file, loaded)

      return loaded
    }

    return yield* new UnsupportedImportError({
      specifier,
      location,
      message: `Cannot resolve "${specifier}". Check the relative path. Expected a pure TS or JS file at ${options.join(" or ")}.`,
    })
  })
}

export class ForkCheckEngine extends Context.Service<
  ForkCheckEngine,
  SourceChecks & {
    readonly checkFile: (
      path: string,
      options?: CheckOptionsInput
    ) => Effect.Effect<CheckResult, CheckError | ModelFileError>
    readonly replayFile: (
      path: string,
      decisions: readonly number[],
      options?: { readonly vm?: VmKind }
    ) => Effect.Effect<CheckResult, CheckError | ModelFileError>
  }
>()("forkcheck/ForkCheckEngine") {
  static readonly layer: Layer.Layer<
    ForkCheckEngine,
    never,
    TypeScriptStripper | ForkScriptVm | RustRunner | FileSystem.FileSystem | Path.Path
  > = Layer.effect(
    ForkCheckEngine,
    Effect.gen(function* layer() {
      const rust = yield* RustRunner
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const stripper = yield* TypeScriptStripper
      const checks = yield* sourceCheckOperations(rust.execute)

      const compile = Effect.fnUntraced(function* compile(file: string) {
        const failure = (cause: Error) => new ModelFileError({ path: file, message: cause.message, cause })
        const entry = yield* fs.realPath(file).pipe(Effect.mapError(failure))
        const source = yield* fs.readFileString(entry).pipe(Effect.mapError(failure))

        return yield* stripper.modelFactory(source, {
          modules: { entry, resolve: moduleResolver(fs, path) },
          callSiteHook: modelCallSites,
        })
      })

      const checkFile = Effect.fn("ForkCheckEngine.checkFile")(function* checkFile(
        file: string,
        options?: CheckOptionsInput
      ) {
        return yield* checks.checkSource(yield* compile(file), options)
      })

      const replayFile = Effect.fn("ForkCheckEngine.replayFile")(function* replayFile(
        file: string,
        decisions: readonly number[],
        options?: { readonly vm?: VmKind }
      ) {
        return yield* checks.replay(yield* compile(file), decisions, options)
      })

      return ForkCheckEngine.of({ ...checks, checkFile, replayFile })
    })
  )
}
