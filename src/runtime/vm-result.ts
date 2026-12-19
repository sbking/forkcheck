import { Effect, Schema } from "effect"

import type { VmError } from "./errors.ts"
import { SourceLocation } from "./source-location.ts"
import { VmBudgetExceededError } from "./vm-budget-exceeded-error.ts"
import { VmExecutionError } from "./vm-execution-error.ts"

export const VmDiagnostic = Schema.Struct({
  kind: Schema.String,
  message: Schema.String,
  location: Schema.optionalKey(SourceLocation),
})

// oxlint-disable-next-line eslint/no-redeclare -- A Schema and its decoded type share one name across TypeScript's value and type namespaces.
export const VmResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Unknown,
    valueTruncated: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: VmDiagnostic,
  }),
])

export type VmResult = typeof VmResult.Type

export const TimeoutDiagnosticKind = "TimeoutExceeded"

export const settleVmResult = (result: VmResult): Effect.Effect<unknown, VmError> => {
  if (!result.ok) {
    return result.error.kind === TimeoutDiagnosticKind
      ? Effect.fail(new VmBudgetExceededError({ budget: "time", message: result.error.message }))
      : Effect.fail(new VmExecutionError(result.error))
  }

  return result.valueTruncated === true
    ? Effect.fail(
        new VmBudgetExceededError({ budget: "output", message: "The guest result exceeded the VM output budget" })
      )
    : Effect.succeed(result.value)
}
