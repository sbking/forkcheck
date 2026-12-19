import { Schema } from "effect"

export class ModelFileError extends Schema.TaggedError<ModelFileError, { readonly brand: unique symbol }>()(
  "ModelFileError",
  {
    path: Schema.String,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  }
) {}
