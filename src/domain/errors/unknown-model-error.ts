import { Schema } from "effect"

export class UnknownModelError extends Schema.TaggedError<UnknownModelError, { readonly brand: unique symbol }>()(
  "UnknownModelError",
  {
    id: Schema.String,
    message: Schema.String,
  }
) {}
