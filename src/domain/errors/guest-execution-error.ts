import { Schema } from "effect"

import { SourceLocation } from "../../runtime/source-location.ts"

export class GuestExecutionError extends Schema.TaggedError<GuestExecutionError, { readonly brand: unique symbol }>()(
  "GuestExecutionError",
  {
    kind: Schema.String,
    message: Schema.String,
    modelLocation: Schema.optionalKey(SourceLocation),
  }
) {}
