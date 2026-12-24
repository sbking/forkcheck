import type {
  AnonymousFunctionDeclaration,
  AnyNode,
  ArrowFunctionExpression,
  CallExpression,
  Declaration,
  ExportDefaultDeclaration,
  ForInStatement,
  ForOfStatement,
  ForStatement,
  FunctionDeclaration,
  FunctionExpression,
  Pattern,
  Program,
  Statement,
  SwitchStatement,
} from "acorn"
import { Predicate } from "effect"

export interface CallSiteHook {
  readonly hook: string
  readonly includeSite?: boolean
  readonly methods: readonly string[]
}

export interface Edit {
  readonly start: number
  readonly end: number
  readonly text: string
}

export interface CallSiteEdit extends Edit {
  readonly line: number
  readonly column: number
}

export type FunctionNode =
  | AnonymousFunctionDeclaration
  | ArrowFunctionExpression
  | FunctionDeclaration
  | FunctionExpression

type LoopStatement = ForInStatement | ForOfStatement | ForStatement

type TopLevelNode = Declaration | ExportDefaultDeclaration["declaration"] | Program["body"][number]

const isAcornNode = (value: unknown): value is AnyNode =>
  Predicate.hasProperty(value, "type") &&
  Predicate.isString(value.type) &&
  Predicate.hasProperty(value, "start") &&
  Predicate.isNumber(value.start)

export const isFunctionNode = (node: AnyNode): node is FunctionNode =>
  node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression"

export const childrenOf = (node: AnyNode): AnyNode[] => {
  const fields: [string, unknown][] = Object.entries(node)

  return fields
    .flatMap(([key, value]) => {
      if (key === "loc") {
        return []
      }

      if (Array.isArray(value)) {
        return value.filter(isAcornNode)
      }

      return isAcornNode(value) ? [value] : []
    })
    .toSorted((left, right) => left.start - right.start)
}

export const patternNames = (pattern: Pattern | null | undefined): string[] => {
  if (pattern === null || pattern === undefined) {
    return []
  }

  if (pattern.type === "Identifier") {
    return [pattern.name]
  }

  if (pattern.type === "ObjectPattern") {
    return pattern.properties.flatMap((property) =>
      patternNames(property.type === "RestElement" ? property.argument : property.value)
    )
  }

  if (pattern.type === "ArrayPattern") {
    return pattern.elements.flatMap((element) => patternNames(element))
  }

  if (pattern.type === "RestElement") {
    return patternNames(pattern.argument)
  }

  return pattern.type === "AssignmentPattern" ? patternNames(pattern.left) : []
}

const varNamesIn = (root: AnyNode): string[] => {
  const visit = (node: AnyNode): string[] => {
    if (node !== root && (isFunctionNode(node) || node.type === "StaticBlock")) {
      return []
    }

    const declared =
      node.type === "VariableDeclaration" && node.kind === "var"
        ? node.declarations.flatMap((declarator) => patternNames(declarator.id))
        : []

    return node.type === "ClassBody" ? declared : [...declared, ...childrenOf(node).flatMap(visit)]
  }

  return visit(root)
}

const lexicalNamesIn = (statements: readonly Statement[]): string[] =>
  statements.flatMap((statement) => {
    if (statement.type === "VariableDeclaration") {
      return statement.kind === "var" ? [] : statement.declarations.flatMap((declarator) => patternNames(declarator.id))
    }

    return statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration" ? [statement.id.name] : []
  })

const loopHeadNames = (loop: LoopStatement): string[] => {
  const head = loop.type === "ForStatement" ? loop.init : loop.left

  return head?.type === "VariableDeclaration" && head.kind !== "var"
    ? head.declarations.flatMap((declarator) => patternNames(declarator.id))
    : []
}

const isLoopStatement = (node: AnyNode): node is LoopStatement =>
  node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement"

const ownNamesOf = (fn: FunctionNode): string[] => {
  const ownName = fn.type === "FunctionExpression" && fn.id !== null && fn.id !== undefined ? [fn.id.name] : []

  return [...ownName, ...fn.params.flatMap((param) => patternNames(param))]
}

const blockNamesOf = (node: AnyNode): string[] => {
  if (node.type === "BlockStatement") {
    return lexicalNamesIn(node.body)
  }

  if (node.type === "StaticBlock") {
    return [...lexicalNamesIn(node.body), ...varNamesIn(node)]
  }

  if (node.type === "CatchClause") {
    return patternNames(node.param)
  }

  if (node.type === "ClassExpression") {
    return node.id === null || node.id === undefined ? [] : [node.id.name]
  }

  return isLoopStatement(node) ? loopHeadNames(node) : []
}

// Only the entry and an inline actor body start with a known caller. In a
// helper the caller may be in cleanup or may have operands on its stack.
// Keep line numbers for tracing even where automatic reduction is unsafe.
const canReduce = (call: CallExpression, ancestors: readonly AnyNode[], roots: ReadonlySet<FunctionNode>): boolean => {
  let child: AnyNode = call
  let inExpression = true
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i]
    if (!node) return false
    if (isFunctionNode(node)) return roots.has(node) && child === node.body
    if (node.type === "TryStatement" && child === node.finalizer) return false
    if (inExpression) {
      if (node.type.endsWith("Statement") || node.type === "VariableDeclarator") {
        inExpression = false
      } else if (node.type === "AssignmentExpression" && node.left.type === "Identifier") {
        // A compound assignment keeps the old value. It is still available
        // to the projection when the choice is the first operation on the RHS
        // (e.g. count += c.maybe("bit") ? 1 : 0) and its arguments are inert.
        const first = child === call || (child.type === "ConditionalExpression" && child.test === call)
        if (node.operator !== "=" && (!first || call.arguments.some((arg) => arg.type !== "Literal"))) return false
      } else if (node.type === "BinaryExpression") {
        if (child !== node.left) return false
      } else if (
        node.type !== "UnaryExpression" &&
        node.type !== "ConditionalExpression" &&
        node.type !== "LogicalExpression" &&
        node.type !== "SequenceExpression"
      ) {
        return false
      }
    }
    child = node
  }
  return false
}

export const callSiteEdits = (entry: FunctionNode, receiver: string, hook: CallSiteHook): CallSiteEdit[] => {
  const methods = new Set(hook.methods)
  const edits: CallSiteEdit[] = []
  const ancestors: AnyNode[] = [entry]
  const roots = new Set<FunctionNode>([entry])

  const instrument = (call: CallExpression, receivers: ReadonlySet<string>) => {
    const { callee } = call

    if (callee.type !== "MemberExpression" || callee.computed || callee.optional) {
      return
    }

    const { object, property } = callee

    if (object.type !== "Identifier" || !receivers.has(object.name)) {
      return
    }

    if (property.type !== "Identifier" || !methods.has(property.name)) {
      return
    }

    const body = call.arguments[1]
    if (property.name === "spawn" && body && isFunctionNode(body)) roots.add(body)
    // -3 is reserved by the kernel for an incomplete control position.
    const site = hook.includeSite && !canReduce(call, ancestors, roots) ? -3 : property.start
    const line = property.loc?.start.line
    const end = object.loc?.end

    if (line !== undefined && end !== undefined) {
      edits.push({
        start: object.end,
        end: object.end,
        text: `.${hook.hook}(${line}${hook.includeSite ? `,${site}` : ""})`,
        line: end.line,
        column: end.column,
      })
    }
  }

  const scoped = (outer: ReadonlySet<string>, names: readonly string[]) => {
    const bindings = new Set(outer)
    for (const name of names) bindings.delete(name)
    return bindings
  }

  const visitSwitch = (node: SwitchStatement, outer: Set<string>) => {
    visit(node.discriminant, outer)
    const bindings = scoped(outer, lexicalNamesIn(node.cases.flatMap((item) => item.consequent)))
    for (const item of node.cases) visit(item, bindings)
  }

  const visitFunction = (fn: FunctionNode, outer: Set<string>, isEntry = false): void => {
    const bindings = isEntry ? outer : scoped(outer, ownNamesOf(fn))
    for (const param of isEntry ? fn.params.slice(1) : fn.params) visit(param, bindings)
    visit(fn.body, isEntry ? bindings : scoped(bindings, varNamesIn(fn.body)))
  }

  const visit = (node: AnyNode, outer: Set<string>): void => {
    if (node.type === "CallExpression") instrument(node, outer)
    ancestors.push(node)
    visitChildren(node, outer)
    ancestors.pop()
  }

  const visitChildren = (node: AnyNode, outer: Set<string>): void => {
    if (isFunctionNode(node)) return visitFunction(node, outer)
    if (node.type === "SwitchStatement") return visitSwitch(node, outer)

    // A const alias is stable. Mutable bindings could be reassigned to unrelated objects.
    if (node.type === "VariableDeclaration" && node.kind === "const") {
      for (const declaration of node.declarations) {
        visit(declaration, outer)
        const { id, init } = declaration
        if (id.type === "Identifier" && init?.type === "Identifier" && outer.has(init.name)) outer.add(id.name)
      }
      return
    }
    const names = blockNamesOf(node)
    const bindings = names.length > 0 ? scoped(outer, names) : outer
    for (const child of childrenOf(node)) visit(child, bindings)
  }

  visitFunction(entry, new Set([receiver]), true)

  return edits
}

export const firstParameterName = (fn: FunctionNode): string | undefined => {
  const [first] = fn.params
  const binding = first?.type === "AssignmentPattern" ? first.left : first

  return binding?.type === "Identifier" ? binding.name : undefined
}

const functionBindingsOf = (node: TopLevelNode | null | undefined): [string, FunctionNode][] => {
  if (node === null || node === undefined) {
    return []
  }

  if (node.type === "FunctionDeclaration") {
    return node.id === null ? [] : [[node.id.name, node]]
  }

  if (node.type !== "VariableDeclaration") {
    return []
  }

  return node.declarations.flatMap((declarator): [string, FunctionNode][] => {
    const { id, init } = declarator

    return id.type === "Identifier" && init !== null && init !== undefined && isFunctionNode(init)
      ? [[id.name, init]]
      : []
  })
}

export const topLevelFunctions = (program: Program): Map<string, FunctionNode> =>
  new Map(
    program.body.flatMap((node) =>
      node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration"
        ? functionBindingsOf(node.declaration)
        : functionBindingsOf(node)
    )
  )
