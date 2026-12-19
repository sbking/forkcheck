import { Schema } from "effect"

import { SourceLocation } from "../../runtime/source-location.ts"

export class GuestCompileError extends Schema.TaggedError<GuestCompileError, { readonly brand: unique symbol }>()(
  "GuestCompileError",
  {
    kind: Schema.String,
    message: Schema.String,
    modelLocation: Schema.optionalKey(SourceLocation),
  }
) {}
