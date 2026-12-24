import type { ExportDefaultDeclaration } from "acorn"

import { CallSiteInsertion } from "./call-site-insertion.ts"
import type { Edit } from "./call-site-instrumentation.ts"
import { blank } from "./model-module.ts"

interface Binding {
  readonly edits: readonly Edit[]
  readonly insertions: readonly CallSiteInsertion[]
}

const exportDefaultKeywords = /^export(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n\r\u2028\u2029]*)*default/u

const functionKeywords =
  /^(?:async(?:\s|\/\*[\s\S]*?\*\/)+)?function(?:(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n\r\u2028\u2029]*)*\*)?/u

const finalSemicolon = /;\s*$/u

const matchEnd = (pattern: RegExp, js: string, start: number): number =>
  start + (pattern.exec(js.slice(start))?.[0].length ?? 0)

/** Adds underscores until none of the sources contains the name. */
export const freshName = (base: string, sources: readonly string[]): string => {
  let name = base
  while (sources.some((js) => js.includes(name))) name += "_"
  return name
}

export const insertionAt = (js: string, offset: number, length: number): CallSiteInsertion => {
  const before = js.slice(0, offset)

  return new CallSiteInsertion({
    line: before.split("\n").length,
    column: offset - before.lastIndexOf("\n") - 1,
    length,
  })
}

/** Turns `export default` in front of an expression into a `const`, with `head` before the value and `tail` after it. */
export const bindDefaultExpression = (
  js: string,
  node: ExportDefaultDeclaration,
  binding: string,
  value = { head: "", tail: "" }
): Binding => {
  const keywords = blank(js, node.start, matchEnd(exportDefaultKeywords, js, node.start))
  const head = `const ${binding} =${value.head}`
  const newline = keywords.text.indexOf("\n")
  const firstLine = newline === -1 ? keywords.text.length : newline
  const edits: Edit[] = [{ ...keywords, text: `${head}${keywords.text.slice(Math.min(head.length, firstLine))}` }]
  const insertions: CallSiteInsertion[] = []

  if (head.length > firstLine) {
    insertions.push(insertionAt(js, node.start + firstLine, head.length - firstLine))
  }

  const semicolon = finalSemicolon.exec(js.slice(node.declaration.end, node.end))
  const end = semicolon === null ? node.end : node.declaration.end + semicolon.index
  const text = `${value.tail}${semicolon === null ? ";" : ""}`

  if (text !== "") {
    edits.push({ start: end, end, text })
    insertions.push(insertionAt(js, end, text.length))
  }

  return { edits, insertions }
}

/** Gives a default export a variable that other modules can read, with the `name` and hoisting JavaScript gives it. */
export const bindDefault = (js: string, node: ExportDefaultDeclaration, binding: string): Binding => {
  const { declaration } = node

  if (declaration.type === "FunctionDeclaration" || (declaration.type === "ClassDeclaration" && declaration.id)) {
    const keywords = blank(js, node.start, declaration.start)
    if (declaration.id) return { edits: [keywords], insertions: [] }

    const at = matchEnd(functionKeywords, js, declaration.start)
    const text = ` ${binding}`
    return { edits: [keywords, { start: at, end: at, text }], insertions: [insertionAt(js, at, text.length)] }
  }

  const anonymous =
    declaration.type === "ArrowFunctionExpression" ||
    ((declaration.type === "FunctionExpression" ||
      declaration.type === "ClassExpression" ||
      declaration.type === "ClassDeclaration") &&
      !declaration.id)

  return bindDefaultExpression(js, node, binding, anonymous ? { head: "{default:", tail: "}.default" } : undefined)
}
