import { Schema } from "effect"

import { SourceLocation } from "./source-location.ts"

export class MissingModelExportError extends Schema.TaggedError<
  MissingModelExportError,
  { readonly brand: unique symbol }
>()("MissingModelExportError", {
  message: Schema.String,
  location: Schema.optionalKey(SourceLocation),
}) {}
