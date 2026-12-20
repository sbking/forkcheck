import { Schema } from "effect"

export class RustRunnerError extends Schema.TaggedError<RustRunnerError, { readonly brand: unique symbol }>()(
  "RustRunnerError",
  {
    reason: Schema.Literals([
      "MissingBinary",
      "UnreadableBinary",
      "Unavailable",
      "SpawnFailed",
      "TransportFailed",
      "ExitedAbnormally",
      "MalformedOutput",
    ]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  }
) {
  static unavailable() {
    return new RustRunnerError({ reason: "Unavailable", message: "The Rust VM is not available in this environment" })
  }
}
