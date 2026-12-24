import { Effect, Schema } from "effect"

import { modelErrorMessage } from "../guest/search/encoding.ts"
import type { VmError } from "./errors.ts"
import { SourceLocation } from "./source-location.ts"
import { VmBudgetExceededError } from "./vm-budget-exceeded-error.ts"
import { VmExecutionError } from "./vm-execution-error.ts"

export const VmDiagnostic = Schema.Struct({
  kind: Schema.String,
  message: Schema.String,
  location: Schema.optionalKey(SourceLocation),
  count: Schema.optionalKey(Schema.Natural),
})

// oxlint-disable-next-line eslint/no-redeclare -- A Schema and its decoded type share one name across TypeScript's value and type namespaces.
export const VmResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Unknown,
    warnings: Schema.optionalKey(Schema.Array(VmDiagnostic)),
    valueTruncated: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: VmDiagnostic,
  }),
])

export type VmResult = typeof VmResult.Type

export const TimeoutDiagnosticKind = "TimeoutExceeded"

const groupWarnings = (warnings: readonly (typeof VmDiagnostic.Type)[]) => {
  const grouped = new Map<string, typeof VmDiagnostic.Type>()
  for (const warning of warnings) {
    const { kind, message, location } = warning
    const key = JSON.stringify([kind, message, location])
    const previous = grouped.get(key)
    grouped.set(key, previous ? { ...previous, count: (previous.count ?? 1) + 1 } : warning)
  }
  return [...grouped.values()]
}

export const settleVmResult = (result: VmResult): Effect.Effect<unknown, VmError> => {
  if (!result.ok) {
    return result.error.kind === TimeoutDiagnosticKind
      ? Effect.fail(new VmBudgetExceededError({ budget: "time", message: result.error.message }))
      : Effect.fail(new VmExecutionError({ ...result.error, message: modelErrorMessage(result.error.message) }))
  }

  if (result.valueTruncated === true) {
    return Effect.fail(
      new VmBudgetExceededError({ budget: "output", message: "The guest result exceeded the VM output budget" })
    )
  }

  // Warnings belong to the whole VM run, outside the guest's rewindable worlds.
  return Effect.succeed(
    result.warnings?.length && typeof result.value === "object" && result.value !== null && !Array.isArray(result.value)
      ? { ...result.value, warnings: groupWarnings(result.warnings) }
      : result.value
  )
}
