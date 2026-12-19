import { Match, Schema, TextDiff } from "effect"

import { Scenario } from "../domain/model.ts"
import type { ScenarioDiff } from "../domain/model.ts"

interface VariantInput {
  readonly summary: string
  readonly source: string
}

interface ScenarioInput {
  readonly id: string
  readonly name: string
  readonly blurb: string
  readonly buggy: VariantInput
  readonly fixed: VariantInput
}

const lineRun = (first: number, count: number): number[] => Array.from({ length: count }, (_, offset) => first + offset)

interface DiffCursor {
  readonly buggyLine: number
  readonly fixedLine: number
}

interface EditLines {
  readonly next: DiffCursor
  readonly buggy: readonly number[]
  readonly fixed: readonly number[]
}

const linesOfEdit = (edit: TextDiff.Edit<string>, at: DiffCursor): EditLines => {
  const count = edit.items.length

  return Match.valueTags(edit, {
    Equal: () => ({ next: { buggyLine: at.buggyLine + count, fixedLine: at.fixedLine + count }, buggy: [], fixed: [] }),
    Delete: () => ({
      next: { ...at, buggyLine: at.buggyLine + count },
      buggy: lineRun(at.buggyLine, count),
      fixed: [],
    }),
    Insert: () => ({
      next: { ...at, fixedLine: at.fixedLine + count },
      buggy: [],
      fixed: lineRun(at.fixedLine, count),
    }),
  })
}

export const diffVariants = (buggy: string, fixed: string, id: string): ScenarioDiff => {
  const edits = TextDiff.lines(buggy, fixed)
  const buggyLines: number[] = []
  const fixedLines: number[] = []
  let cursor: DiffCursor = { buggyLine: 1, fixedLine: 1 }

  for (const edit of edits) {
    const lines = linesOfEdit(edit, cursor)
    buggyLines.push(...lines.buggy)
    fixedLines.push(...lines.fixed)
    cursor = lines.next
  }

  return {
    unified: TextDiff.unified(edits, { fromFile: `models/${id}.ts`, toFile: `models/${id}-fixed.ts` }),
    buggyLines,
    fixedLines,
  }
}

const decodeScenario = Schema.decodeSync(Scenario)

export const defineScenario = (input: ScenarioInput): Scenario =>
  decodeScenario({
    meta: { id: input.id, name: input.name, blurb: input.blurb },
    buggy: { variant: "buggy", file: `models/${input.id}.ts`, ...input.buggy },
    fixed: { variant: "fixed", file: `models/${input.id}-fixed.ts`, ...input.fixed },
    diff: diffVariants(input.buggy.source, input.fixed.source, input.id),
  })
