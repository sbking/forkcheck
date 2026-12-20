import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Layer } from "effect"

import { RustRunnerError } from "./domain/errors/rust-runner-error.ts"
import { ForkScriptVm } from "./runtime/forkscript-vm.ts"
import { TypeScriptStripper } from "./runtime/typescript-stripper.ts"
import { ForkCheckEngine } from "./services/fork-check-engine.ts"
import { RustRunner } from "./services/rust-runner.ts"

// Only the first Rust execution needs to resolve the binary and scan PATH.
export const ForkCheckNodeLayer = Layer.effect(
  ForkCheckEngine,
  Effect.gen(function* nodeEngine() {
    const services = yield* Effect.context<NodeServices.NodeServices>()
    const runner = yield* Effect.cached(
      RustRunner.pipe(
        Effect.provide(RustRunner.layer),
        Effect.provide(services),
        Effect.catchTag("ConfigError", (cause) =>
          Effect.fail(
            new RustRunnerError({
              reason: "Unavailable",
              message: cause.message,
              cause,
            })
          )
        )
      )
    )
    return yield* ForkCheckEngine.make((program, options) =>
      Effect.flatMap(runner, (service) => service.execute(program, options))
    )
  })
).pipe(
  Layer.provide(Layer.mergeAll(TypeScriptStripper.layer, ForkScriptVm.layer)),
  Layer.provideMerge(NodeServices.layer)
)
