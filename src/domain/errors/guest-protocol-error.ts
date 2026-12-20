import { Schema } from "effect"

export class GuestProtocolError extends Schema.TaggedError<GuestProtocolError, { readonly brand: unique symbol }>()(
  "GuestProtocolError",
  {
    operation: Schema.String,
    message: Schema.String,
    vm: Schema.optionalKey(Schema.Literals(["ts", "rust"])),
  }
) {}
