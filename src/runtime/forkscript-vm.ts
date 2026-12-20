import { Context, Duration, Effect, Layer, Schema } from "effect"
import type { Types } from "effect"
import type { Runtime } from "forkscript/effect"

import type { VmError } from "./errors.ts"
import { settleVmResult, VmResult } from "./vm-result.ts"

export interface VmSettings {
  readonly seed?: number | undefined
  readonly nowMs?: number | undefined
  readonly maxLiveObjects?: number | undefined
}

export interface ExecuteOptions extends VmSettings {
  readonly timeout?: Duration.Input | undefined
  readonly maxOutputBytes?: number | undefined
}

const decodeResult = Schema.decodeEffect(VmResult)

const limitsOf = ({ timeout, maxOutputBytes, maxLiveObjects }: ExecuteOptions): Runtime.Limits => {
  const limits: Types.Mutable<Runtime.Limits> = {}

  if (timeout !== undefined) {
    const millis = Duration.toMillis(Duration.fromInputUnsafe(timeout))

    if (Number.isFinite(millis)) {
      limits.timeoutMs = Math.max(1, Math.ceil(millis))
    }
  }

  if (maxOutputBytes !== undefined) {
    limits.maxOutputBytes = maxOutputBytes
  }

  if (maxLiveObjects !== undefined) limits.maxLiveObjects = maxLiveObjects

  return limits
}

export class ForkScriptVm extends Context.Service<
  ForkScriptVm,
  {
    readonly execute: (program: string, options?: ExecuteOptions) => Effect.Effect<unknown, VmError>
  }
>()("forkcheck/ForkScriptVm") {
  static readonly layer: Layer.Layer<ForkScriptVm> = Layer.succeed(
    ForkScriptVm,
    ForkScriptVm.of({
      execute: Effect.fn("ForkScriptVm.execute")(function* execute(program: string, options: ExecuteOptions = {}) {
        const { Runtime } = yield* Effect.promise(() => import("forkscript/effect"))
        const runtime = Runtime.make({
          typescript: false,
          deterministic: { nowMs: options.nowMs ?? 0, seed: options.seed ?? 0 },
          limits: limitsOf(options),
        })
        const result = yield* runtime.execute(program)

        return yield* decodeResult(result).pipe(Effect.orDie, Effect.flatMap(settleVmResult))
      }),
    })
  )
}
