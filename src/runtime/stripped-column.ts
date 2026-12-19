import { Schema } from "effect"

export class StrippedColumn extends Schema.Class<StrippedColumn, { readonly brand: unique symbol }>(
  "forkcheck/StrippedColumn"
)({
  line: Schema.Int,
  generated: Schema.Int,
  original: Schema.Int,
}) {}

export const strippedToOriginal = (segments: readonly StrippedColumn[], line: number, column: number): number => {
  let nearest: StrippedColumn | undefined

  for (const segment of segments) {
    if (segment.line < line) {
      continue
    }

    if (segment.line > line || segment.generated > column) {
      break
    }

    nearest = segment
  }

  return nearest === undefined ? column : nearest.original + (column - nearest.generated)
}
