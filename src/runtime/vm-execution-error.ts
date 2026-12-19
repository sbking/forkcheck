import { Schema } from "effect"

import { SourceLocation } from "./source-location.ts"

export class VmExecutionError extends Schema.TaggedError<VmExecutionError, { readonly brand: unique symbol }>()(
  "VmExecutionError",
  {
    kind: Schema.String,
    message: Schema.String,
    location: Schema.optionalKey(SourceLocation),
  }
) {}
