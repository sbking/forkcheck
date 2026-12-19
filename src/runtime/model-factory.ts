import { Schema } from "effect"

import { CallSiteInsertion } from "./call-site-insertion.ts"
import { SourceLocation } from "./source-location.ts"
import { StrippedColumn, strippedToOriginal } from "./stripped-column.ts"

const ModuleMap = Schema.Struct({
  file: Schema.String,
  offset: Schema.Int,
  lines: Schema.Int,
  columns: Schema.Array(StrippedColumn),
  strippedColumns: Schema.Array(StrippedColumn),
})

export type ModuleSourceMap = typeof ModuleMap.Type

export class ModelFactory extends Schema.Class<ModelFactory, { readonly brand: unique symbol }>(
  "forkcheck/ModelFactory"
)({
  source: Schema.String,
  entryName: Schema.String,
  lineOffset: Schema.Int,
  entryLocation: Schema.optionalKey(SourceLocation),
  insertions: Schema.optionalKey(Schema.Array(CallSiteInsertion)),
  strippedColumns: Schema.optionalKey(Schema.Array(StrippedColumn)),
  modules: Schema.optionalKey(Schema.Array(ModuleMap)),
}) {
  originalColumn(line: number, column: number): number {
    let shift = 0
    let insertedAt: number | undefined

    for (const insertion of this.insertions ?? []) {
      if (insertion.line !== line) {
        continue
      }

      const at = insertion.column + shift

      if (column < at) {
        break
      }

      if (column < at + insertion.length) {
        insertedAt = insertion.column
        break
      }

      shift += insertion.length
    }

    return strippedToOriginal(this.strippedColumns ?? [], line, insertedAt ?? column - shift)
  }

  originalLocation(factoryLine: number, column: number): SourceLocation | undefined {
    if (this.modules !== undefined) {
      const module = this.modules.find(({ offset, lines }) => factoryLine > offset && factoryLine <= offset + lines)

      if (module === undefined) {
        return undefined
      }

      const line = factoryLine - module.offset
      const mapped = strippedToOriginal(module.columns, line, column)

      return {
        file: module.file,
        line,
        column:
          module.offset === this.lineOffset
            ? this.originalColumn(line, mapped)
            : strippedToOriginal(module.strippedColumns, line, mapped),
      }
    }

    const line = factoryLine - this.lineOffset

    if (line < 1) {
      return undefined
    }

    const location = { line, column: this.originalColumn(line, column) }

    return this.entryLocation?.file === undefined ? location : { ...location, file: this.entryLocation.file }
  }
}
