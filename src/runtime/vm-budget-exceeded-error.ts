import { Schema } from "effect"

export class VmBudgetExceededError extends Schema.TaggedError<
  VmBudgetExceededError,
  { readonly brand: unique symbol }
>()("VmBudgetExceededError", {
  budget: Schema.Literals(["time", "output", "objects"]),
  message: Schema.String,
  vm: Schema.optionalKey(Schema.Literals(["ts", "rust"])),
}) {}
