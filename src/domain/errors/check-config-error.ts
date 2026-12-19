import { Schema } from "effect"

export class CheckConfigError extends Schema.TaggedError<CheckConfigError, { readonly brand: unique symbol }>()(
  "CheckConfigError",
  {
    message: Schema.String,
  }
) {}
