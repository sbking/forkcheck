import { Schema } from "effect"

import { SourceLocation } from "../../runtime/source-location.ts"

export class GuestExecutionError extends Schema.TaggedError<GuestExecutionError, { readonly brand: unique symbol }>()(
  "GuestExecutionError",
  {
    kind: Schema.String,
    message: Schema.String,
    vm: Schema.optionalKey(Schema.Literals(["ts", "rust"])),
    modelLocation: Schema.optionalKey(SourceLocation),
  }
) {}
