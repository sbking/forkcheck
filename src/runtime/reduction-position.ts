import type { AnyNode, CallExpression, Identifier, MemberExpression } from "acorn"

import type { FunctionNode } from "./call-site-instrumentation.ts"

export interface ReadGuard {
  readonly receiver: Identifier
  readonly key: string
  readonly method: boolean
}

type Bindings = ReadonlyMap<string, { readonly kind: string }>

const stable = (node: AnyNode, bindings: Bindings): node is Identifier =>
  node.type === "Identifier" && bindings.get(node.name)?.kind === "constant"

const staticKey = (member: MemberExpression) => {
  const key = member.property
  if (!member.computed && key.type === "Identifier") return key.name
  if (member.computed && key.type === "Literal" && (typeof key.value === "number" || typeof key.value === "string"))
    return String(key.value)
  return undefined
}

// A choice with literal arguments cannot change a binding before its checkpoint.
// A helper, a join or a suspension can. Keep compound assignments particularly
// narrow because JS loads the old value before it starts the right hand side.
const literalChoice = (call: CallExpression) =>
  call.arguments.every(
    (arg) =>
      arg.type === "Literal" ||
      (arg.type === "ArrayExpression" && arg.elements.every((item) => item?.type === "Literal"))
  )

// Only cross positions whose live operands are still represented at the call.
// Inspect property reads before evaluating them so even a self-deleting getter
// cannot supply hidden state. A caller must pass the same proof independently.
export const reductionOwner = (
  call: CallExpression,
  ancestors: readonly AnyNode[],
  bindings: Bindings,
  choice = false,
  reads?: ReadGuard[]
): FunctionNode | undefined => {
  let child: AnyNode = call
  let unchanged = choice && literalChoice(call)
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i]
    if (!node) return undefined
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return child === node.body && !node.async && !node.generator ? node : undefined
      case "TryStatement":
        if (child === node.finalizer) return undefined
        break
      case "ForInStatement":
      case "ForOfStatement":
        if (child === node.left) return undefined
        break
      case "SwitchCase":
        if (child === node.test) return undefined
        break
      case "VariableDeclarator":
        if (child !== node.init) return undefined
        break
      case "AssignmentExpression": {
        const { left } = node
        if (child !== node.right) return undefined
        if (left.type === "MemberExpression") {
          const key = staticKey(left)
          if (!choice || !stable(left.object, bindings) || key === undefined) return undefined
          if (node.operator !== "=") {
            if (!reads) return undefined
            reads.push({ receiver: left.object, key, method: false })
          }
        } else if (left.type !== "Identifier") return undefined
        if (node.operator !== "=") {
          const first = child === call || (child.type === "ConditionalExpression" && child.test === call)
          if (!unchanged || !first) return undefined
        }
        unchanged = false
        break
      }
      case "BinaryExpression":
        if (child === node.right && node.left.type !== "Literal" && !(unchanged && node.left.type === "Identifier"))
          return undefined
        break
      case "CallExpression": {
        if (child === node.callee) break
        if (!choice || child !== call || node.arguments[0] !== call) return undefined
        const fn = node.callee
        if (fn.type === "MemberExpression" && stable(fn.object, bindings) && reads) {
          const key = staticKey(fn)
          if (key !== "push" && key !== "add") return undefined
          reads.push({ receiver: fn.object, key, method: true })
        } else if (fn.type !== "Identifier" || bindings.get(fn.name)?.kind !== "helper" || !unchanged) return undefined
        unchanged = false
        break
      }
      case "MemberExpression":
        if (child !== node.object && !stable(node.object, bindings)) return undefined
        break
      case "Property":
        if (node.computed || child !== node.value || node.kind !== "init") return undefined
        break
      case "ObjectExpression":
        if (node.properties[0] !== child) return undefined
        break
      case "ConditionalExpression":
        if (child !== node.test) unchanged = false
        break
      case "LogicalExpression":
        if (child !== node.left) unchanged = false
        break
      case "SequenceExpression":
        if (child !== node.expressions[0]) unchanged = false
        break
      case "ChainExpression":
      case "UpdateExpression":
      case "UnaryExpression":
      case "VariableDeclaration":
      case "ExpressionStatement":
      case "ReturnStatement":
      case "ThrowStatement":
      case "BlockStatement":
      case "CatchClause":
      case "IfStatement":
      case "ForStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "LabeledStatement":
      case "SwitchStatement":
        break
      default:
        return undefined
    }
    child = node
  }
  return undefined
}
