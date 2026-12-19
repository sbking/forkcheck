import { Schema } from "effect"

export class CallSiteInsertion extends Schema.Class<CallSiteInsertion, { readonly brand: unique symbol }>(
  "forkcheck/CallSiteInsertion"
)({
  line: Schema.Int,
  column: Schema.Int,
  length: Schema.Int,
}) {}
