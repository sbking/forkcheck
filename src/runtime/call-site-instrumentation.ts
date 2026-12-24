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
  Identifier,
  ObjectPattern,
  Pattern,
  Position,
  Program,
  Statement,
  SwitchStatement,
  VariableDeclaration,
} from "acorn"
import { Predicate } from "effect"

import { reductionOwner } from "./reduction-position.ts"
import type { ReadGuard } from "./reduction-position.ts"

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

const headNamesOf = (node: AnyNode): string[] => {
  if (node.type === "CatchClause") {
    return patternNames(node.param)
  }

  if (node.type === "ClassExpression") {
    return node.id === null || node.id === undefined ? [] : [node.id.name]
  }

  return isLoopStatement(node) ? loopHeadNames(node) : []
}

/** The names a node gives a new value, leaving out `const`, `let` and nested nodes. */
const assignedNames = (node: AnyNode): string[] => {
  if (node.type === "AssignmentExpression") return patternNames(node.left)
  if (node.type === "UpdateExpression") return node.argument.type === "Identifier" ? [node.argument.name] : []
  if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
    return node.left.type === "VariableDeclaration" ? [] : patternNames(node.left)
  }

  // A `var` can share its name with a parameter, so its initializer reassigns that parameter.
  return node.type === "VariableDeclaration" && node.kind === "var"
    ? node.declarations.flatMap(({ id }) => patternNames(id))
    : []
}

export const reassignedNamesIn = (node: AnyNode): string[] => [
  ...assignedNames(node),
  ...childrenOf(node).flatMap(reassignedNamesIn),
]

type Binding =
  | { readonly kind: "api" }
  | { readonly kind: "method"; readonly method: string; readonly hook: string }
  | { readonly kind: "helper"; readonly fn: FunctionNode }
  | { readonly kind: "constant" }

type Bindings = Map<string, Binding>

// Stands in for the hook of an object that replaced the API. It leaves the call to that object's own method.
const unmarked = "function(){return this}"

const apiBinding: Binding = { kind: "api" }
const constant: Binding = { kind: "constant" }

// Non-computed names do not read the binding. Shorthand properties do.
const isPropertyName = (node: Identifier, parent?: AnyNode) => {
  if (parent?.type === "MemberExpression") return !parent.computed && parent.property === node
  if (parent?.type === "Property" && parent.shorthand) return false
  return (
    (parent?.type === "Property" || parent?.type === "MethodDefinition" || parent?.type === "PropertyDefinition") &&
    !parent.computed &&
    parent.key === node
  )
}

/**
 * Wraps a model so its marked calls reach the method their object holds when they run. The model can replace a method,
 * or copy the API with another one, even through a helper. Such a call runs unmarked, and later calls keep their lines
 * but no site: a replaced method can run a callback more often than the compiler assumed, so states can't merge.
 * Inspect the descriptor without invoking a getter. A getter can change an operand even when it returns the original
 * method. The guest supplies the intrinsic so a binding named Object in the model cannot shadow it.
 */
export const checkedModel = (model: string, { hook }: CallSiteHook): string =>
  `(model=>typeof model!=="function"?model:api=>{const original={...api},at=api.${hook};let replaced=false;` +
  `api.${hook}=function(line,site,method){if(method===undefined||at.descriptor(this,method)?.value===original[method])` +
  `return at(line,replaced?0:site);replaced=true;return this};return model(api)})(${model})`

/**
 * Marks the API calls in the entry function. It follows a name only while it can't stand for anything else: the
 * parameter, its destructured methods, and local aliases that nothing reassigns. Calls it can't follow stay unmarked.
 * The model can still replace a method on the object itself, so the hook compares the method when the call runs.
 */
export const callSiteEdits = (
  entry: FunctionNode,
  js: string,
  hook: CallSiteHook,
  program: Program,
  guards: string
): CallSiteEdit[] => {
  const methods = new Set(hook.methods)
  const edits: CallSiteEdit[] = []
  const followed = new WeakSet<VariableDeclaration>()
  let reassignedNames: ReadonlySet<string> | undefined
  const reassigned = (name: string) => (reassignedNames ??= new Set(reassignedNamesIn(entry))).has(name)

  // Set when the model replaces its parameter. Direct calls may then reach any object, so they stay as written.
  let apiReplaced = false

  let hookPrefix = "__forkcheckAt"
  while (js.includes(hookPrefix)) hookPrefix += "_"
  let hookCount = 0
  const nextHook = () => hookPrefix + hookCount++

  const push = (start: number, end: number, text: string, at: Position | undefined) => {
    if (at !== undefined) edits.push({ start, end, text, line: at.line, column: at.column })
  }

  const ancestors: AnyNode[] = [entry]
  const callers = new Map<FunctionNode, Set<FunctionNode | undefined>>()
  const sites: Array<() => void> = []
  const reducible = new Set<FunctionNode>()
  const spawns = new WeakSet<CallExpression>()

  const addCaller = (fn: FunctionNode, owner: FunctionNode | undefined) => {
    const uses = callers.get(fn) ?? new Set<FunctionNode | undefined>()
    uses.add(owner)
    callers.set(fn, uses)
  }

  const noteReference = (node: Identifier, bindings: Bindings) => {
    const binding = bindings.get(node.name)
    if (binding?.kind !== "helper") return
    const parent = ancestors.at(-1)
    if (parent?.type === "VariableDeclarator" && parent.id === node) return
    if (isPropertyName(node, parent)) return
    const direct =
      parent?.type === "CallExpression" &&
      (parent.callee === node || (spawns.has(parent) && parent.arguments[1] === node))
    addCaller(binding.fn, direct ? reductionOwner(parent, ancestors.slice(0, -1), bindings, "helper") : undefined)
  }

  const instrument = (call: CallExpression, bindings: Bindings) => {
    const { callee } = call
    const member = apiMethodOf(callee, bindings)
    const binding = callee.type === "Identifier" ? bindings.get(callee.name) : undefined
    const method = binding?.kind === "method" ? binding.method : member?.property.name
    if (method === undefined) return
    const reads: ReadGuard[] = []
    const owner = hook.includeSite
      ? reductionOwner(call, ancestors, bindings, method === "maybe" || method === "choose" ? "choice" : "other", reads)
      : undefined
    if (method === "spawn") {
      spawns.add(call)
      const body = call.arguments[1]
      if (body && isFunctionNode(body)) addCaller(body, owner)
    }
    const statement = reads.length ? ancestors.findLast((node) => node.type === "ExpressionStatement") : undefined
    const mark = (site: Identifier) => {
      // The guest reserves -3 for an incomplete control position. Keep the
      // actual source line for traces even when a visit must be skipped.
      // The proof also relies on `spawn` starting its body once, which a replacement need not do.
      const position = owner && !apiReplaced && reducible.has(owner) ? site.start : -3
      if (position > 0) {
        for (const read of reads) {
          const { receiver } = read
          if (read.kind === "method") {
            // Leave the original callee in the VM's diagnostics. A leading
            // parenthesis could join this statement to the previous line.
            const { span, key } = read
            const wrap = statement?.start !== span.start
            const name = js.slice(receiver.start, receiver.end)
            push(
              span.start,
              span.start,
              `${wrap ? "(" : ""}${guards}.read(${position},${name},"${key}",true),`,
              span.loc?.start
            )
            if (wrap) push(span.end, span.end, ")", span.loc?.end)
          } else {
            const index = read.kind === "index"
            push(
              receiver.start,
              receiver.start,
              `${guards}.${index ? "index" : "read"}(${position},`,
              receiver.loc?.start
            )
            push(receiver.end, receiver.end, index ? ")" : `,${JSON.stringify(read.key)},false)`, receiver.loc?.end)
          }
        }
      }
      return `${site.loc?.start.line ?? 0}${hook.includeSite ? `,${position},"${method}"` : ""}`
    }
    if (callee.type === "Identifier" && binding?.kind === "method") {
      const renamed = callee.name !== binding.method
      // The hook runs whatever the name holds, and marks the call only when that is the API's own method.
      sites.push(() =>
        push(
          callee.start,
          renamed ? callee.end : callee.start,
          `${binding.hook}.call({${binding.method}:${callee.name}},${mark(callee)}).${renamed ? binding.method : ""}`,
          callee.loc?.start
        )
      )
    } else if (member !== undefined) {
      const { object, property, optional } = member
      sites.push(() => {
        if (!apiReplaced) {
          push(object.end, object.end, `${optional ? "?" : ""}.${hook.hook}(${mark(property)})`, object.loc?.end)
        }
      })
    }
  }

  const apiMethodOf = (node: AnyNode, bindings: Bindings) => {
    if (node.type !== "MemberExpression" || node.computed) return undefined
    const { object, property, optional } = node

    return object.type === "Identifier" &&
      bindings.get(object.name)?.kind === "api" &&
      property.type === "Identifier" &&
      methods.has(property.name)
      ? { object, property, optional }
      : undefined
  }

  /** The local names a pattern gives to API methods. A default or nested pattern could bind something else. */
  const methodsIn = (pattern: ObjectPattern, fixed: boolean): [string, string][] =>
    pattern.properties.flatMap((property): [string, string][] => {
      if (property.type === "RestElement" || property.computed || property.value.type !== "Identifier") return []
      const { key, value } = property
      const method = key.type === "Identifier" ? key.name : key.type === "Literal" ? String(key.value) : ""

      return methods.has(method) && (fixed || !reassigned(value.name)) ? [[value.name, method]] : []
    })

  const bindMethods = (bindings: Bindings, names: readonly [string, string][]) => {
    const at = nextHook()
    for (const [name, method] of names) bindings.set(name, { kind: "method", method, hook: at })
    return at
  }

  const follow = (declaration: VariableDeclaration, bindings: Bindings) => {
    if (followed.has(declaration) || (declaration.kind !== "const" && declaration.kind !== "let")) return
    followed.add(declaration)
    const fixed = declaration.kind === "const"

    for (const { id, init, end, loc } of declaration.declarations) {
      // This includes destructured names and for-of bindings with no initializer.
      if (fixed) for (const name of patternNames(id)) bindings.set(name, constant)
      if (init === null || init === undefined) continue
      const source = init.type === "Identifier" ? bindings.get(init.name) : undefined
      let api = init.type === "Identifier" && source?.kind === "api" ? init.name : undefined
      let names: [string, string][] = []

      if (id.type === "Identifier") {
        if (!fixed && reassigned(id.name)) continue
        const member = apiMethodOf(init, bindings)

        if (source?.kind === "api" || source?.kind === "method") {
          bindings.set(id.name, source)
        } else if (member !== undefined && !member.optional) {
          api = member.object.name
          names = [[id.name, member.property.name]]
        } else if (fixed && isFunctionNode(init)) {
          bindings.set(id.name, { kind: "helper", fn: init })
        }
      } else if (id.type === "ObjectPattern" && api !== undefined) {
        names = methodsIn(id, fixed)
      }

      if (names.length > 0)
        push(end, end, `,${bindMethods(bindings, names)}=${api}.${hook.hook}??${unmarked}`, loc?.end)
    }
  }

  const scoped = (outer: Bindings, names: readonly string[]) => {
    const bindings = new Map(outer)
    for (const name of names) bindings.delete(name)
    return bindings
  }

  // Follow a block's aliases first, so functions declared above them are marked too.
  const block = (outer: Bindings, statements: readonly Statement[]) => {
    const bindings = scoped(outer, lexicalNamesIn(statements))
    for (const statement of statements) {
      if (statement.type === "VariableDeclaration") follow(statement, bindings)
      if (statement.type === "FunctionDeclaration" && !reassigned(statement.id.name)) {
        bindings.set(statement.id.name, { kind: "helper", fn: statement })
      }
    }
    return bindings
  }

  const visitSwitch = (node: SwitchStatement, outer: Bindings) => {
    visit(node.discriminant, outer)
    const bindings = block(
      outer,
      node.cases.flatMap((item) => item.consequent)
    )
    for (const item of node.cases) visit(item, bindings)
  }

  const visitFunction = (fn: FunctionNode, outer: Bindings, isEntry = false): void => {
    const bindings = isEntry ? outer : scoped(outer, ownNamesOf(fn))
    if (!isEntry && fn.type === "FunctionExpression" && fn.id) bindings.set(fn.id.name, { kind: "helper", fn })
    for (const param of isEntry ? fn.params.slice(1) : fn.params) visit(param, bindings)
    visit(fn.body, isEntry ? bindings : scoped(bindings, varNamesIn(fn.body)))
  }

  const visit = (node: AnyNode, outer: Bindings): void => {
    if (node.type === "CallExpression") instrument(node, outer)
    if (assignedNames(node).some((name) => outer.get(name)?.kind === "api")) apiReplaced = true
    if (hook.includeSite && node.type === "Identifier") noteReference(node, outer)
    ancestors.push(node)
    visitChildren(node, outer)
    ancestors.pop()
  }

  const visitChildren = (node: AnyNode, outer: Bindings): void => {
    if (isFunctionNode(node)) return visitFunction(node, outer)
    if (node.type === "SwitchStatement") return visitSwitch(node, outer)
    // The head of a `for` loop. Statements were followed with their block.
    if (node.type === "VariableDeclaration") follow(node, outer)

    const bindings =
      node.type === "BlockStatement"
        ? block(outer, node.body)
        : node.type === "StaticBlock"
          ? block(scoped(outer, varNamesIn(node)), node.body)
          : scoped(outer, headNamesOf(node))
    for (const child of childrenOf(node)) visit(child, bindings)
  }

  const [first] = entry.params
  const parameter = first?.type === "AssignmentPattern" ? first.left : first
  const bindings: Bindings = new Map()

  if (parameter?.type === "Identifier") {
    bindings.set(parameter.name, apiBinding)
  } else if (parameter?.type === "ObjectPattern") {
    const names = methodsIn(parameter, false)

    if (names.length > 0) {
      const { start, loc } = parameter
      push(
        start + 1,
        start + 1,
        `${hook.hook}:${bindMethods(bindings, names)}=${unmarked},`,
        loc ? { line: loc.start.line, column: loc.start.column + 1 } : undefined
      )
    }
  }

  // Re-entering the model can itself hide a pending completion. Track its
  // local references just like a helper's, including aliases of the export.
  const names = entryNames(program, entry)
  for (const name of names) {
    if (!bindings.has(name) && !entry.params.some((param) => patternNames(param).includes(name)))
      bindings.set(name, { kind: "helper", fn: entry })
  }
  const shadowed = new Set([...ownNamesOf(entry), ...varNamesIn(entry.body)])
  for (const node of declarationsIn(program)) {
    if (node?.type !== "VariableDeclaration" || node.kind !== "const") continue
    for (const { id } of node.declarations) {
      for (const name of patternNames(id)) if (!shadowed.has(name) && !bindings.has(name)) bindings.set(name, constant)
    }
  }
  if (bindings.size > 0) visitFunction(entry, bindings, true)
  if (!callers.has(entry) && !referencedOutsideEntry(program, entry, names)) reducible.add(entry)

  // Prove every caller safe before marking a helper's sites. A single escape,
  // recursive cycle, unknown callback or caller in cleanup breaks the proof.
  let changed = true
  while (changed) {
    changed = false
    for (const [fn, uses] of callers) {
      if (
        fn !== entry &&
        !fn.generator &&
        !fn.async &&
        !reducible.has(fn) &&
        [...uses].every((owner) => owner && reducible.has(owner))
      ) {
        reducible.add(fn)
        changed = true
      }
    }
  }
  for (const edit of sites) edit()
  return edits.toSorted((left, right) => left.start - right.start || left.end - right.end)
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

const declarationsIn = (program: Program): (TopLevelNode | null | undefined)[] =>
  program.body.map((node) =>
    node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration" ? node.declaration : node
  )

const entryNames = (program: Program, entry: FunctionNode) => {
  const names = new Set<string>()
  if (entry.type !== "ArrowFunctionExpression" && entry.id) names.add(entry.id.name)
  for (const node of declarationsIn(program)) {
    if (node?.type !== "VariableDeclaration") continue
    for (const { id, init } of node.declarations) {
      if (
        id.type === "Identifier" &&
        (init === entry || (node.kind === "const" && init?.type === "Identifier" && names.has(init.name)))
      )
        names.add(id.name)
    }
  }
  return names
}

// A top-level helper or a stored callback can also invoke the entry again.
// Merely defining, aliasing or exporting the entry doesn't call it.
const referencedOutsideEntry = (program: Program, entry: FunctionNode, names: ReadonlySet<string>) => {
  const referenced = (node: AnyNode, parent?: AnyNode): boolean => {
    if (node === entry || node.type === "ExportSpecifier") return false
    if (node.type === "ExportDefaultDeclaration" && node.declaration.type === "Identifier") return false
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      names.has(node.id.name) &&
      (node.init === entry || node.init?.type === "Identifier")
    )
      return false
    if (node.type === "Identifier") return names.has(node.name) && !isPropertyName(node, parent)
    return childrenOf(node).some((child) => referenced(child, node))
  }
  return names.size > 0 && referenced(program)
}

/** The top-level function a name stands for, through any `const` aliases. */
export const functionNamed = (program: Program, name: string): FunctionNode | undefined => {
  const declarations = declarationsIn(program)
  const functions = new Map(declarations.flatMap(functionBindingsOf))
  const aliases = new Map(
    declarations.flatMap((node): [string, string][] =>
      node?.type === "VariableDeclaration" && node.kind === "const"
        ? node.declarations.flatMap(({ id, init }): [string, string][] =>
            id.type === "Identifier" && init?.type === "Identifier" ? [[id.name, init.name]] : []
          )
        : []
    )
  )

  let current: string | undefined = name
  while (current !== undefined && !functions.has(current)) {
    const next = aliases.get(current)
    aliases.delete(current)
    current = next
  }

  return current === undefined ? undefined : functions.get(current)
}
