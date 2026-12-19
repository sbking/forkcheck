import { Schema } from "effect"

import { SourceLocation } from "./source-location.ts"

export class UnsupportedImportError extends Schema.TaggedError<
  UnsupportedImportError,
  { readonly brand: unique symbol }
>()("UnsupportedImportError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
  specifier: Schema.String,
  location: SourceLocation,
}) {}
