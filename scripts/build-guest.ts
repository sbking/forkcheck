import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, FileSystem, Layer, Path } from "effect"

import { TypeScriptStripper } from "../src/runtime/typescript-stripper.ts"
import { expectedGuestBundle, GuestBundleError, guestBundleUrl } from "./guest-bundle.ts"

const check = process.argv.includes("--check")

const program = Effect.gen(function* program() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bundle = yield* path.fromFileUrl(guestBundleUrl)
  const expected = yield* expectedGuestBundle
  const current = yield* fs.readFileString(bundle).pipe(Effect.orElseSucceed(() => ""))

  if (current === expected) {
    return yield* Console.log(`${path.basename(bundle)} is up to date`)
  }

  if (check) {
    return yield* new GuestBundleError({
      message: `${path.basename(bundle)} is stale: run \`pnpm run build:guest\``,
    })
  }

  yield* fs.writeFileString(bundle, expected)

  return yield* Console.log(`wrote ${path.basename(bundle)}`)
})

NodeRuntime.runMain(program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, TypeScriptStripper.layer))))
