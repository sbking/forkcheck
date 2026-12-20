import type { AnyNode, Program } from "acorn"

import { childrenOf } from "./call-site-instrumentation.ts"
import type { Edit } from "./call-site-instrumentation.ts"
import { ModelSyntaxError } from "./model-syntax-error.ts"
import { strippedToOriginal } from "./stripped-column.ts"
import type { StrippedColumn } from "./stripped-column.ts"

/**
 * ForkScript has WeakMap but no private syntax. Keep the supported subset deliberately small.
 * A cell preserves assignments and updates without making the field enumerable or public.
 */
export const privateFieldEdits = (
  program: Program,
  js: string,
  columns: readonly StrippedColumn[],
  file?: string
): Edit[] => {
  const edits: Edit[] = []
  let prefix = "__forkcheckSlot"
  while (js.includes(prefix)) prefix += "_"
  let next = 0

  const unsupported = (node: AnyNode): never => {
    const line = node.loc?.start.line ?? 1
    const column = strippedToOriginal(columns, line, node.loc?.start.column ?? 0)
    throw new ModelSyntaxError({
      location: file === undefined ? { line, column } : { file, line, column },
      message:
        "Unsupported #private syntax. Use simple instance fields with literal initializers on a base class, or model private state with a WeakMap.",
    })
  }

  const visit = (node: AnyNode, parent: AnyNode, slots: ReadonlyMap<string, string>): void => {
    if (node.type === "ClassDeclaration") {
      const fields = node.body.body.filter((item) => item.type === "PropertyDefinition")
      const privateFields = fields.filter((field) => field.key.type === "PrivateIdentifier")
      if (privateFields.length > 0) {
        if (node.superClass || fields.length !== privateFields.length) unsupported(node)
        const bindings = new Map(slots)
        const start =
          parent.type === "ExportDefaultDeclaration" || parent.type === "ExportNamedDeclaration"
            ? parent.start
            : node.start
        let init = ""
        for (const field of privateFields) {
          if (
            field.static ||
            field.key.type !== "PrivateIdentifier" ||
            (field.value && field.value.type !== "Literal")
          ) {
            return unsupported(field)
          }
          const slot = prefix + next++
          bindings.set(field.key.name, slot)
          const value = field.value ? js.slice(field.value.start, field.value.end) : "void 0"
          init += `${slot}.set(this,{value:${value}});`
          edits.push({ start, end: start, text: `const ${slot}=new WeakMap();` })
          edits.push({
            start: field.start,
            end: field.end,
            text: js.slice(field.start, field.end).replaceAll(/[^\r\n]/gu, " "),
          })
        }
        const ctor = node.body.body.find((item) => item.type === "MethodDefinition" && item.kind === "constructor")
        const at = ctor?.type === "MethodDefinition" ? ctor.value.body.start + 1 : node.body.start + 1
        edits.push({ start: at, end: at, text: ctor ? init : `constructor(){${init}}` })
        for (const item of node.body.body) if (item.type !== "PropertyDefinition") visit(item, node, bindings)
        return
      }
    }
    if (node.type === "MemberExpression" && node.property.type === "PrivateIdentifier") {
      const slot = slots.get(node.property.name)
      if (
        !slot ||
        node.optional ||
        (node.object.type !== "ThisExpression" && node.object.type !== "Identifier") ||
        node.loc?.start.line !== node.loc?.end.line ||
        (parent.type === "CallExpression" && parent.callee === node)
      ) {
        return unsupported(node)
      }
      edits.push({
        start: node.start,
        end: node.end,
        text: `${slot}.get(${js.slice(node.object.start, node.object.end)}).value`,
      })
      return
    }
    if (node.type === "PrivateIdentifier") return unsupported(node)
    for (const child of childrenOf(node)) visit(child, node, slots)
  }

  visit(program, program, new Map())
  return edits
}
