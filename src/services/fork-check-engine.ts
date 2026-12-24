import { Context, Effect, FileSystem, Layer, Path } from "effect"

import { ModelFileError } from "../domain/errors/model-file-error.ts"
import type { CheckOptionsInput, ReplayOptions } from "../domain/model.ts"
import type { CheckResult } from "../domain/result.ts"
import { ModelFactory } from "../runtime/model-factory.ts"
import type { ModuleFile, ModuleRequest } from "../runtime/model-module.ts"
import { TypeScriptStripper } from "../runtime/typescript-stripper.ts"
import { UnsupportedImportError } from "../runtime/unsupported-import-error.ts"
import { RustRunner } from "./rust-runner.ts"
import { modelCallSites, sourceCheckOperations } from "./source-check-engine.ts"
import type { CheckError, SourceChecks } from "./source-check-engine.ts"

const candidates = (path: Path.Path, importer: string, specifier: string): readonly string[] => {
  const file = path.resolve(path.dirname(importer), specifier)
  const index = [path.join(file, "index.ts"), path.join(file, "index.js")]

  // As in Node and TypeScript, `.` and `..` name a directory, even beside a file with the same name.
  if (/(?:^|\/)\.{1,2}$/u.test(specifier)) {
    return index
  }

  if (specifier.endsWith("/")) {
    return [...index, `${file}.ts`, `${file}.js`]
  }

  if (file.endsWith(".js")) {
    return [file, `${file.slice(0, -3)}.ts`]
  }

  return file.endsWith(".ts") ? [file] : [`${file}.ts`, `${file}.js`, ...index]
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
      options?: ReplayOptions
    ) => Effect.Effect<CheckResult, CheckError | ModelFileError>
  }
>()("forkcheck/ForkCheckEngine") {
  static readonly make = (execute: Parameters<typeof sourceCheckOperations>[0]) =>
    Effect.gen(function* makeEngine() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const stripper = yield* TypeScriptStripper
      const checks = yield* sourceCheckOperations(execute)

      const compile = Effect.fnUntraced(function* compile(file: string) {
        const failure = (cause: Error) => new ModelFileError({ path: file, message: cause.message, cause })
        const entry = yield* fs.realPath(file).pipe(Effect.mapError(failure))
        const source = yield* fs.readFileString(entry).pipe(Effect.mapError(failure))

        const factory = yield* stripper.modelFactory(source, {
          modules: { entry, resolve: moduleResolver(fs, path) },
          callSiteHook: modelCallSites,
        })
        const display = (name: string) => {
          const relative = path.relative(path.resolve("."), name)
          return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)
            ? name
            : relative
        }
        return new ModelFactory({
          ...factory,
          ...(factory.modules
            ? { modules: factory.modules.map((module) => ({ ...module, file: display(module.file) })) }
            : {}),
          ...(factory.entryLocation?.file
            ? { entryLocation: { ...factory.entryLocation, file: display(factory.entryLocation.file) } }
            : {}),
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
        options?: ReplayOptions
      ) {
        return yield* checks.replay(yield* compile(file), decisions, options)
      })

      return ForkCheckEngine.of({ ...checks, checkFile, replayFile })
    })

  static readonly layer = Layer.effect(
    ForkCheckEngine,
    RustRunner.use((runner) => ForkCheckEngine.make(runner.execute))
  )
}
