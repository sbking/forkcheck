import type { AnyNode, AssignmentExpression, Expression, Program } from "acorn"

import { childrenOf } from "./call-site-instrumentation.ts"
import type { Edit } from "./call-site-instrumentation.ts"
import { ModelSyntaxError } from "./model-syntax-error.ts"
import type { TypeScriptToken } from "./typescript-tokens.ts"

interface SourceMember {
  readonly name: TypeScriptToken
  readonly hasValue: boolean
  /** Whether a type assertion is part of the value, as in `"open" as any`. */
  readonly asserted: boolean
}

interface CompiledMember {
  readonly start: number
  readonly end: number
  readonly key: string
  readonly value: Expression
  /** The inner `E["A"] = A` of `E[E["A"] = A] = "A"`. */
  readonly reversed: AssignmentExpression | undefined
}

interface CompiledEnum {
  readonly name: string
  readonly members: readonly CompiledMember[]
}

const opening = new Set(["{", "${", "(", "["])
const closing = new Set(["}", ")", "]"])

/** The members of every enum that emits code, in source order. */
const sourceEnums = (tokens: readonly TypeScriptToken[]): SourceMember[][] =>
  tokens.flatMap((token, start) => {
    if (token.label !== "enum" || token.isType) return []
    const members: SourceMember[] = []
    let member: TypeScriptToken[] = []
    let depth = 0

    for (const next of tokens.slice(start + 3)) {
      const code = !next.isType
      if (code && closing.has(next.label)) depth -= 1
      if (depth < 0 || (depth === 0 && code && next.label === ",")) {
        const [name, equals] = member
        if (name) members.push({ name, hasValue: equals !== undefined, asserted: member.some(({ isType }) => isType) })
        if (depth < 0) break
        member = []
        continue
      }
      if (code && opening.has(next.label)) depth += 1
      member.push(next)
    }

    return [members]
  })

/** Reads `E["A"] = value`. */
const memberAssignment = (node: Expression, name: string) =>
  node.type === "AssignmentExpression" &&
  node.left.type === "MemberExpression" &&
  node.left.object.type === "Identifier" &&
  node.left.object.name === name
    ? { node, property: node.left.property }
    : undefined

/** Reads `var E; (function (E) { ... })(E || (E = {}));`, which is how Sucrase writes an enum. */
const compiledEnum = (declaration: AnyNode, call: AnyNode | undefined, js: string): CompiledEnum | undefined => {
  if (declaration.type !== "VariableDeclaration" || call?.type !== "ExpressionStatement") return undefined
  const { expression } = call
  if (expression.type !== "CallExpression" || expression.callee.type !== "FunctionExpression") return undefined
  const [parameter] = expression.callee.params
  if (parameter?.type !== "Identifier") return undefined
  const { name } = parameter
  if (!js.startsWith(`var ${name}; (function (${name})`, declaration.start)) return undefined
  if (!js.slice(0, call.end).endsWith(`)(${name} || (${name} = {}));`)) return undefined

  const variables = new Map<string, Expression>()
  const members: CompiledMember[] = []
  for (const statement of expression.callee.body.body) {
    if (statement.type === "VariableDeclaration") {
      for (const { id, init } of statement.declarations)
        if (id.type === "Identifier" && init) variables.set(id.name, init)
    }
    if (statement.type !== "ExpressionStatement") continue
    const outer = memberAssignment(statement.expression, name)
    const reversed = outer && outer.property.type !== "PrivateIdentifier" && memberAssignment(outer.property, name)
    const { property, node } = reversed || outer || {}
    if (property?.type !== "Literal" || node === undefined) return undefined
    const key = String(property.value)
    const value = (node.right.type === "Identifier" && node.right.name === key && variables.get(key)) || node.right
    members.push({ start: statement.start, end: statement.end, key, value, reversed: reversed ? node : undefined })
  }

  return { name, members }
}

const compiledEnums = (node: AnyNode, js: string): CompiledEnum[] => {
  const statements = childrenOf(node)

  return statements.flatMap((statement, index) => {
    const declaration = statement.type === "ExportNamedDeclaration" ? (statement.declaration ?? statement) : statement
    const found = compiledEnum(declaration, statements[index + 1], js)
    return found === undefined ? compiledEnums(statement, js) : [found]
  })
}

/** Whether TypeScript can work out the value itself. A string it can't work out has the type `any`. */
const isConstant = (node: Expression): boolean => {
  if (node.type === "Literal" || node.type === "Identifier") return true
  if (node.type === "TemplateLiteral") return node.expressions.every(isConstant)
  if (node.type === "BinaryExpression")
    return node.left.type !== "PrivateIdentifier" && isConstant(node.left) && isConstant(node.right)
  return node.type === "MemberExpression" && node.object.type !== "Super" && isConstant(node.object)
}

/** Whether a value is certainly a string, following references to earlier members. */
const isString = (node: Expression, compiled: CompiledEnum, before: number): boolean => {
  if (node.type === "Literal") return typeof node.value === "string"
  if (node.type === "TemplateLiteral") return true
  if (node.type === "BinaryExpression")
    return (
      node.operator === "+" &&
      node.left.type !== "PrivateIdentifier" &&
      (isString(node.left, compiled, before) || isString(node.right, compiled, before))
    )

  const index = compiled.members.findIndex(({ key }) => node.type === "Identifier" && node.name === key)
  const member = compiled.members[index]
  return index < before && member !== undefined && isString(member.value, compiled, index)
}

/**
 * Sucrase adds a reverse property, such as `E["open"] = "Open"`, for every member whose value isn't a plain string. As
 * in TypeScript, a member that turns out to be a string gets none, so an alias can't overwrite another member.
 */
export const enumEdits = (program: Program, js: string, tokens: readonly TypeScriptToken[], file?: string): Edit[] => {
  const sources = sourceEnums(tokens)
  const compiled = compiledEnums(program, js)

  if (sources.length !== compiled.length) throw new Error("ForkCheck couldn't match this file's enums to their code")

  return compiled.flatMap((item, index) => {
    const members = sources[index] ?? []
    if (members.length !== item.members.length) throw new Error(`ForkCheck couldn't read the enum ${item.name}`)

    return item.members.flatMap(({ start, end, key, value, reversed }, at): Edit[] => {
      const source = members[at]
      const previous = item.members[at - 1]

      if (source && !source.hasValue) {
        if (previous === undefined || !isString(previous.value, item, at - 1)) return []
        throw new ModelSyntaxError({
          location: file === undefined ? source.name.location : { ...source.name.location, file },
          message: `Give the enum member ${key} a value. TypeScript can't count on from the string before it.`,
        })
      }

      if (reversed === undefined || source?.asserted || !isConstant(value)) return []
      const reference = `${item.name}[${JSON.stringify(key)}]`
      return [
        { start, end: reversed.start, text: "if (typeof (" },
        { start: reversed.end, end, text: `) !== "string") ${item.name}[${reference}] = ${JSON.stringify(key)};` },
      ]
    })
  })
}
