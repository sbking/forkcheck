import { getFormattedTokens } from "sucrase"
import type { Options } from "sucrase"

import type { SourceLocation } from "./source-location.ts"

export const stripOptions: Options = {
  transforms: ["typescript"],
  keepUnusedImports: true,
  disableESTransforms: true,
  filePath: "model.ts",
}

export interface TypeScriptToken {
  readonly label: string
  readonly text: string
  readonly isType: boolean
  readonly location: SourceLocation
}

/**
 * Reads Sucrase's token table. Sucrase is also what erases types, so its tokens show exactly what it takes for one.
 * Every cell is padded to the width of its column, so rows have one length even when a token contains a line break.
 */
export const typeScriptTokens = (source: string): TypeScriptToken[] => {
  const table = getFormattedTokens(source, stripOptions)
  const header = table.split("\n", 1)[0] ?? ""
  const width = header.length + 1
  const columns = ["Location", "Label", "Raw", "contextualKeyword", "isType", "identifierRole"].map((name) =>
    header.indexOf(name)
  )
  const [location = -1, label, raw, keyword, isType, role] = columns

  if (location !== 0 || columns.includes(-1) || (table.length + 1) % width !== 0) {
    throw new Error("Unexpected token table")
  }

  return Array.from({ length: (table.length + 1) / width - 1 }, (_, index) => {
    const row = table.slice((index + 1) * width, (index + 2) * width)
    const start = /^(?<line>\d+):(?<column>\d+)-/u.exec(row)?.groups

    if (start === undefined) {
      throw new Error("Unexpected token location")
    }

    return {
      label: row.slice(label, raw).trim(),
      text: row.slice(raw, keyword).trim(),
      isType: row.slice(isType, role).trim() !== "",
      location: { line: Number(start.line), column: Number(start.column) - 1 },
    }
  })
}
