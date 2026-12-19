import { Schema } from "effect"

import { SourceLocation } from "./source-location.ts"

export class ModelSyntaxError extends Schema.TaggedError<ModelSyntaxError, { readonly brand: unique symbol }>()(
  "ModelSyntaxError",
  {
    message: Schema.String,
    location: Schema.optionalKey(SourceLocation),
  }
) {}
