import { Schema } from "effect"

// oxlint-disable-next-line eslint/no-redeclare -- A Schema and its decoded type share one name across TypeScript's value and type namespaces.
export const SourceLocation = Schema.Struct({
  file: Schema.optionalKey(Schema.String),
  line: Schema.Int,
  column: Schema.Int,
})

export type SourceLocation = typeof SourceLocation.Type
