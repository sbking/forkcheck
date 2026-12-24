import type { AnyNode, AssignmentExpression, Expression, PrivateIdentifier, Program } from "acorn"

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
  readonly topLevel: boolean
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
const compiledEnum = (
  declaration: AnyNode,
  call: AnyNode | undefined,
  js: string
): Omit<CompiledEnum, "topLevel"> | undefined => {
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
    return found === undefined ? compiledEnums(statement, js) : [{ ...found, topLevel: node.type === "Program" }]
  })
}

/** `unknown` means that TypeScript could see a string where this file's code alone doesn't show one. */
type Kind = "string" | "other" | "unknown"

/**
 * Finds out whether TypeScript can tell that a member is a string. It follows other members and constants, but not
 * calls, variables or type assertions, so a string that comes from those still gets a reverse property.
 */
const memberKinds = (
  program: Program,
  enums: readonly CompiledEnum[],
  asserted: ReadonlySet<CompiledMember>,
  tokens: readonly TypeScriptToken[]
) => {
  const imports = new Set<string>()
  const constants = new Map<string, Expression>()

  for (const node of program.body) {
    if (node.type === "ImportDeclaration") for (const { local } of node.specifiers) imports.add(local.name)
    const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue
    for (const { id, init } of declaration.declarations)
      if (id.type === "Identifier" && init) constants.set(id.name, init)
  }

  /** Whether a constant's type is written out, or a literal's is asserted. TypeScript then ignores its value. */
  const typed = (name: string, literal: boolean) =>
    tokens.some(
      (token, at) =>
        token.text === name &&
        ["const", ","].includes(tokens[at - 1]?.text ?? "") &&
        (tokens[at + 1]?.isType || (literal && tokens[at + 3]?.isType))
    )

  const kindOfMember = (
    member: CompiledMember,
    current: CompiledEnum,
    seen: ReadonlySet<Expression> = new Set()
  ): Kind => {
    const { value } = member
    const kind = kindOf(value, current, seen)
    if (kind !== "string" || !asserted.has(member)) return kind
    // `"open" as any` hides the string from TypeScript. An assertion inside a longer expression may not.
    return value.type === "Literal" || value.type === "Identifier" ? "other" : "unknown"
  }

  const kindOfNamed = (enumName: string, key: string, seen: ReadonlySet<Expression>): Kind | undefined => {
    for (const item of enums) {
      const member = item.topLevel && item.name === enumName && item.members.find((other) => other.key === key)
      if (member) return kindOfMember(member, item, seen)
    }
    return undefined
  }

  const kindOf = (
    node: Expression | PrivateIdentifier,
    current: CompiledEnum | undefined,
    seen: ReadonlySet<Expression>
  ): Kind => {
    if (node.type === "PrivateIdentifier" || seen.has(node)) return "other"
    const next = new Set([...seen, node])

    if (node.type === "Literal") return typeof node.value === "string" ? "string" : "other"
    if (node.type === "TemplateLiteral") return "string"
    if (node.type === "BinaryExpression") {
      if (node.operator !== "+") return "other"
      const sides = [kindOf(node.left, current, next), kindOf(node.right, current, next)]
      return sides.includes("string") ? "string" : sides.includes("unknown") ? "unknown" : "other"
    }

    if (node.type === "Identifier") {
      const own = current?.members.find(({ key }) => key === node.name)
      if (own && current) return kindOfMember(own, current, next)
      if (current && !current.topLevel) return "unknown"
      const merged = current && kindOfNamed(current.name, node.name, next)
      if (merged) return merged
      if (imports.has(node.name)) return "unknown"
      const init = constants.get(node.name)
      if (init === undefined) return "other"
      if (typed(node.name, init.type === "Literal")) return "other"
      const kind = kindOf(init, undefined, next)
      return kind === "string" && init.type !== "Literal" ? "unknown" : kind
    }

    if (node.type === "MemberExpression") {
      if (node.object.type === "Super") return "other"
      const { object, property, computed } = node
      const key = !computed && property.type === "Identifier" ? property.name : undefined
      const name = property.type === "Literal" ? String(property.value) : key
      const found =
        object.type === "Identifier" && name !== undefined ? kindOfNamed(object.name, name, next) : undefined
      if (found) return found
      let root: AnyNode = object
      while (root.type === "MemberExpression") root = root.object
      return root.type === "Identifier" && (imports.has(root.name) || current?.topLevel === false) ? "unknown" : "other"
    }

    return "other"
  }

  return kindOfMember
}

/**
 * Sucrase adds a reverse property, such as `E["open"] = "Open"`, for every member whose value isn't a plain string. As
 * in TypeScript, a member known to be a string gets none, so an alias can't overwrite another member. If this file
 * doesn't show whether TypeScript would know, the model stops when the value turns out to be a string.
 */
export const enumEdits = (program: Program, js: string, tokens: readonly TypeScriptToken[], file?: string): Edit[] => {
  const sources = sourceEnums(tokens)
  const compiled = compiledEnums(program, js)

  if (sources.length !== compiled.length) throw new Error("ForkCheck couldn't match this file's enums to their code")

  const asserted = new Set<CompiledMember>()
  for (const [index, { name, members }] of compiled.entries()) {
    if (sources[index]?.length !== members.length) throw new Error(`ForkCheck couldn't read the enum ${name}`)
    for (const [at, member] of members.entries()) if (sources[index]?.[at]?.asserted) asserted.add(member)
  }
  const kindOf = memberKinds(program, compiled, asserted, tokens)

  return compiled.flatMap((item, index) => {
    const members = sources[index] ?? []

    return item.members.flatMap((member, at): Edit[] => {
      const { start, end, key, reversed } = member
      const source = members[at]
      const previous = item.members[at - 1]

      if (source && !source.hasValue) {
        if (previous === undefined || kindOf(previous, item) !== "string") return []
        throw new ModelSyntaxError({
          location: file === undefined ? source.name.location : { ...source.name.location, file },
          message: `Give the enum member ${key} a value. TypeScript can't count on from the string before it.`,
        })
      }

      if (reversed === undefined) return []
      const kind = kindOf(member, item)
      if (kind === "other") return []
      if (kind === "string")
        return [
          { start, end: reversed.start, text: "" },
          { start: reversed.end, end, text: ";" },
        ]

      const reference = `${item.name}[${JSON.stringify(key)}]`
      const message = `ForkCheck can't tell how TypeScript compiles the enum member ${key}. Write its string in the enum.`
      return [
        { start, end: reversed.start, text: "if (typeof (" },
        {
          start: reversed.end,
          end,
          text: `) === "string") throw new SyntaxError(${JSON.stringify(message)}); ${item.name}[${reference}] = ${JSON.stringify(key)};`,
        },
      ]
    })
  })
}
