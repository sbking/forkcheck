import { StrippedColumn } from "./stripped-column.ts"

const BASE64_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

const VLQ_BASE = 32

const SOURCE_COLUMN_FIELD = 3

const WHITESPACE = /\s/u

interface MappedColumn {
  readonly generated: number
  readonly original: number
}

const fromVlqSigned = (value: number): number => {
  const magnitude = Math.floor(value / 2)

  return value % 2 === 1 ? -magnitude : magnitude
}

const decodeVlqFields = (segment: string): number[] => {
  const fields: number[] = []
  let value = 0
  let scale = 1

  for (const char of segment) {
    const digit = BASE64_DIGITS.indexOf(char)
    value += (digit % VLQ_BASE) * scale

    if (digit >= VLQ_BASE) {
      scale *= VLQ_BASE
      continue
    }

    fields.push(fromVlqSigned(value))
    value = 0
    scale = 1
  }

  return fields
}

const settleOnKeptToken = (
  columns: readonly MappedColumn[],
  strippedText: string,
  sourceText: string
): MappedColumn[] =>
  columns.map((column, index) => {
    const next = columns[index + 1]
    const end = next === undefined ? sourceText.length : Math.max(next.original, column.original)
    const char = strippedText.charAt(column.generated)

    if (char === "" || WHITESPACE.test(char)) {
      return column
    }

    const kept = sourceText.indexOf(char, column.original)

    return kept !== -1 && kept < end ? { generated: column.generated, original: kept } : column
  })

export const strippedColumnsOf = (mappings: string, js: string, source: string): StrippedColumn[] => {
  const jsLines = js.split("\n")
  const sourceLines = source.split("\n")
  const moved: StrippedColumn[] = []
  let original = 0

  for (const [index, lineMappings] of mappings.split(";").entries()) {
    const columns: MappedColumn[] = []
    let generated = 0

    for (const segment of lineMappings.split(",")) {
      const fields = decodeVlqFields(segment)
      const generatedDelta = fields[0] ?? 0
      const originalDelta = fields[SOURCE_COLUMN_FIELD]
      generated += generatedDelta

      if (originalDelta !== undefined) {
        original += originalDelta
        columns.push({ generated, original })
      }
    }

    const settled = settleOnKeptToken(columns, jsLines[index] ?? "", sourceLines[index] ?? "")

    if (settled.some((column) => column.generated !== column.original)) {
      moved.push(...settled.map((column) => new StrippedColumn({ line: index + 1, ...column })))
    }
  }

  return moved
}
