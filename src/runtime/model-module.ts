import { parse, tokenizer } from "acorn"
import type { AnyNode, Identifier, Literal, Node, Program, VariableDeclaration } from "acorn"
import { Effect, Option, Predicate, Schema } from "effect"
import { getFormattedTokens, transform } from "sucrase"
import type { Options } from "sucrase"

import { childrenOf, patternNames } from "./call-site-instrumentation.ts"
import type { Edit } from "./call-site-instrumentation.ts"
import { ModelSyntaxError } from "./model-syntax-error.ts"
import { privateFieldEdits } from "./private-fields.ts"
import { SourceLocation } from "./source-location.ts"
import { strippedColumnsOf } from "./source-map-columns.ts"
import { StrippedColumn, strippedToOriginal } from "./stripped-column.ts"
import { UnsupportedImportError } from "./unsupported-import-error.ts"

export interface ModuleRequest {
  readonly specifier: string
  readonly location: SourceLocation
  readonly names: readonly string[]
  readonly star: boolean
}

export interface ModelModule {
  readonly js: string
  readonly strippedColumns: readonly StrippedColumn[]
  readonly program: Program
  readonly requests: readonly ModuleRequest[]
  readonly exports: ReadonlySet<string>
  readonly file: string | undefined
}

export interface ModuleFile {
  readonly path: string
  readonly source: string
}

export interface ModelModules {
  readonly entry: string
  readonly resolve: (importer: string, request: ModuleRequest) => Effect.Effect<ModuleFile, UnsupportedImportError>
}

const decodeLocatedError = Schema.decodeUnknownOption(Schema.Struct({ loc: SourceLocation }))

const transformPrefix = /^Error transforming model\.ts: /u

const positionSuffix = / \(\d+:\d+\)$/u

const atFile = (location: SourceLocation, file?: string): SourceLocation =>
  file === undefined ? location : { ...location, file }

export const syntaxError = (
  cause: unknown,
  file?: string,
  columns: readonly StrippedColumn[] = [],
  fromSucrase = true
): ModelSyntaxError => {
  const raw = Predicate.isError(cause) ? cause.message : String(cause)
  const message = raw.replace(transformPrefix, "").replace(positionSuffix, "")

  return Option.match(decodeLocatedError(cause), {
    onNone: () => new ModelSyntaxError({ message, location: atFile({ line: 1, column: 0 }, file) }),
    onSome: ({ loc }) =>
      new ModelSyntaxError({
        message,
        location: atFile(
          {
            line: loc.line,
            column: fromSucrase ? Math.max(0, loc.column - 1) : strippedToOriginal(columns, loc.line, loc.column),
          },
          file
        ),
      }),
  })
}

export const locationOf = (node: Node, module: Pick<ModelModule, "file" | "strippedColumns">): SourceLocation => {
  const line = node.loc?.start.line ?? 1

  return atFile(
    { line, column: strippedToOriginal(module.strippedColumns, line, node.loc?.start.column ?? 0) },
    module.file
  )
}

export const applyEdits = (js: string, edits: readonly Edit[]): string => {
  let out = ""
  let cursor = 0

  for (const edit of edits.toSorted((left, right) => left.start - right.start || left.end - right.end)) {
    out += `${js.slice(cursor, edit.start)}${edit.text}`
    cursor = edit.end
  }

  return `${out}${js.slice(cursor)}`
}

const lineContent = /[^\n\r\u2028\u2029]/gu

export const blank = (js: string, start: number, end: number): Edit => ({
  start,
  end,
  text: js.slice(start, end).replaceAll(lineContent, " "),
})

/** Blanks a whole statement. The semicolon keeps the lines around it apart, as the statement did. */
export const blankStatement = (js: string, start: number, end: number): Edit => {
  const edit = blank(js, start, end)
  return { ...edit, text: `;${edit.text.slice(1)}` }
}

export const exportedName = (node: Identifier | Literal): string =>
  node.type === "Identifier" ? node.name : String(node.value)

export const unsupportedImport = (
  specifier: string,
  location: SourceLocation,
  reason: string
): UnsupportedImportError =>
  new UnsupportedImportError({
    specifier,
    location,
    message: [
      `${reason} "${specifier}".`,
      "ForkCheck runs models in a deterministic, confined JS/TS VM sandbox with no host I/O or external npm runtime packages.",
      "Use static relative imports of pure .ts or .js files with checkFile or the CLI. Use `import type` for types.",
      "Stub I/O with in-memory state and model faults with check.maybe() or check.choose().",
    ].join("\n"),
  })

const nonErasable = /\b(?:namespace|module)\b/u

const stripOptions: Options = {
  transforms: ["typescript"],
  keepUnusedImports: true,
  disableESTransforms: true,
  filePath: "model.ts",
}

interface TypeScriptToken {
  readonly label: string
  readonly text: string
  readonly isType: boolean
  readonly location: SourceLocation
}

/**
 * Reads Sucrase's token table. Sucrase is also what erases types, so its tokens show exactly what it takes for one.
 * Every cell is padded to the width of its column, so rows have one length even when a token contains a line break.
 */
const typeScriptTokens = (source: string): TypeScriptToken[] => {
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

/** The index of the last token in an ambient namespace or module, whose body holds only types. */
const ambientEnd = (tokens: readonly TypeScriptToken[], keyword: number): number => {
  let index = keyword + 1
  if (tokens[index]?.label === "string") index += 1
  else {
    while (tokens[index]?.label === "name") {
      index += 1
      if (tokens[index]?.label !== ".") break
      index += 1
    }
  }

  if (tokens[index]?.label !== "{") return keyword

  for (let depth = 0; index < tokens.length; index += 1) {
    const label = tokens[index]?.label
    if (label === "{" || label === "${") depth += 1
    else if (label === "}") depth -= 1
    if (depth === 0) return index
  }

  return tokens.length
}

/** Finds a namespace that would run code. Sucrase erases it without a word, so the model would run without it. */
const checkErasable = (source: string, file?: string): ModelSyntaxError | undefined => {
  if (!nonErasable.test(source)) {
    return undefined
  }

  let tokens: readonly TypeScriptToken[]
  try {
    tokens = typeScriptTokens(source)
  } catch (cause) {
    return new ModelSyntaxError({
      location: atFile({ line: 1, column: 0 }, file),
      message: `ForkCheck couldn't check this file for runtime namespaces: ${String(cause)}`,
    })
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    const next = tokens[index + 1]
    if (token === undefined || next === undefined) break

    if (token.label === "declare") {
      if (["namespace", "module", "global"].includes(next.text)) index = ambientEnd(tokens, index + 1)
      continue
    }

    const { text: keyword, location } = token
    if (token.label !== "name" || !token.isType || !next.isType) continue
    if (keyword !== "namespace" && keyword !== "module") continue

    const before = tokens[index - 1]
    const after = tokens[index + 2]?.label
    // `(module): module is { ... }` tests the type of a parameter.
    const predicate = next.text === "is" && before?.isType === true && [":", "=>", "asserts"].includes(before.text)

    if (next.label === "string" || (next.label === "name" && (after === "{" || after === ".") && !predicate)) {
      return new ModelSyntaxError({
        location: atFile(location, file),
        message:
          `TypeScript ${keyword} declarations generate runtime code. ForkCheck accepts erasable TypeScript. Use a plain object with ` +
          "`as const` or pure functions in a relative module.",
      })
    }
  }

  return undefined
}

const stripModel = (source: string, file?: string) => {
  const result = transform(source, { ...stripOptions, sourceMapOptions: { compiledFilename: "model.js" } })

  return {
    js: result.code,
    file,
    strippedColumns: strippedColumnsOf(result.sourceMap?.mappings ?? "", result.code, source),
  }
}

/** Applies edits that keep source lines intact, and composes their column shifts with Sucrase's. */
const editModule = (stripped: ReturnType<typeof stripModel>, edits: readonly Edit[]): ReturnType<typeof stripModel> => {
  const columns = [...stripped.strippedColumns]
  let shift = 0
  let lastLine = 0
  for (const edit of edits.toSorted((a, b) => a.start - b.start)) {
    const delta = edit.text.length - (edit.end - edit.start)
    if (delta === 0) continue
    const before = stripped.js.slice(0, edit.start)
    const line = before.split("\n").length
    if (lastLine !== line) shift = 0
    lastLine = line
    const end = edit.end - before.lastIndexOf("\n") - 1
    for (const [index, item] of columns.entries()) {
      if (item.line === line && item.generated >= end + shift) {
        columns[index] = new StrippedColumn({ ...item, generated: item.generated + delta })
      }
    }
    shift += delta
    columns.push(
      new StrippedColumn({
        line,
        generated: end + shift,
        original: strippedToOriginal(stripped.strippedColumns, line, end),
      })
    )
  }

  return {
    ...stripped,
    js: applyEdits(stripped.js, edits),
    strippedColumns: columns.sort((a, b) => a.line - b.line || a.generated - b.generated),
  }
}

const relativeSpecifier = /^\.{1,2}(?:\/|$)/u

const dynamicImport = (node: AnyNode, module: ModelModule): UnsupportedImportError | undefined => {
  const requireCall =
    node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require"

  if (node.type === "ImportExpression" || requireCall) {
    const specifier = node.type === "ImportExpression" ? node.source : node.arguments[0]

    return unsupportedImport(
      specifier?.type === "Literal" ? String(specifier.value) : module.js.slice(node.start, node.end),
      locationOf(node, module),
      "Use a static ESM import instead of loading"
    )
  }

  for (const child of childrenOf(node)) {
    const error = dynamicImport(child, module)

    if (error !== undefined) {
      return error
    }
  }

  return undefined
}

const usingDeclaration = (node: AnyNode): VariableDeclaration | undefined => {
  if (node.type === "VariableDeclaration" && (node.kind === "using" || node.kind === "await using")) {
    return node
  }

  for (const child of childrenOf(node)) {
    const found = usingDeclaration(child)

    if (found !== undefined) {
      return found
    }
  }

  return undefined
}

type ModuleStatement = Program["body"][number]

const declaredExports = (node: ModuleStatement): string[] => {
  if (node.type === "ExportDefaultDeclaration") {
    return ["default"]
  }

  if (node.type === "ExportAllDeclaration" && node.exported) {
    return [exportedName(node.exported)]
  }

  if (node.type !== "ExportNamedDeclaration") {
    return []
  }

  const { declaration } = node

  if (declaration === undefined || declaration === null) {
    return node.specifiers.map(({ exported }) => exportedName(exported))
  }

  return declaration.type === "VariableDeclaration"
    ? declaration.declarations.flatMap(({ id }) => patternNames(id))
    : [declaration.id.name]
}

const moduleRequest = (node: ModuleStatement, module: ModelModule): ModuleRequest | undefined => {
  const location = locationOf(node, module)

  if (node.type === "ExportAllDeclaration") {
    return { specifier: String(node.source.value), location, names: [], star: !node.exported }
  }

  if (node.type === "ImportDeclaration") {
    const names = node.specifiers.flatMap((binding) => {
      if (binding.type === "ImportSpecifier") {
        return [exportedName(binding.imported)]
      }

      return binding.type === "ImportDefaultSpecifier" ? ["default"] : []
    })

    return { specifier: String(node.source.value), location, names, star: false }
  }

  if (node.type === "ExportNamedDeclaration" && node.source) {
    const names = node.specifiers.map(({ local }) => exportedName(local))

    return { specifier: String(node.source.value), location, names, star: false }
  }

  return undefined
}

const isInlineTypeOnly = (node: ModuleStatement, module: ModelModule, source: string): boolean => {
  if (
    (node.type !== "ExportNamedDeclaration" && node.type !== "ImportDeclaration") ||
    !node.source ||
    node.specifiers.length > 0
  ) {
    return false
  }

  const start = locationOf(node, module)
  const end = locationOf(node.source, module)
  const lines = source.split("\n").slice(start.line - 1, end.line)
  const last = lines.length - 1
  lines[last] = lines[last]?.slice(0, end.column) ?? ""

  const clause = lines.join("\n").slice(start.column)
  const tokens = tokenizer(clause, { ecmaVersion: "latest" })

  for (const token of tokens) {
    if (token.type.label === "{") {
      const next = tokens.getToken()

      return clause.slice(next.start, next.end) === "type"
    }
  }

  return false
}

export const parseModelModule = Effect.fnUntraced(function* parseModelModule(source: string, file?: string) {
  let stripped = yield* Effect.try({
    try: () => stripModel(source, file),
    catch: (cause) => syntaxError(cause, file),
  })

  const invalid = checkErasable(source, file)

  if (invalid !== undefined) {
    return yield* invalid
  }

  const parseJs = () =>
    Effect.try({
      try: () =>
        parse(stripped.js, { ecmaVersion: "latest", sourceType: "module", locations: true, allowHashBang: true }),
      catch: (cause) => syntaxError(cause, file, stripped.strippedColumns, false),
    })
  let program = yield* parseJs()
  if (stripped.js.includes("#")) {
    const changes = yield* Effect.try({
      try: () => privateFieldEdits(program, stripped.js, stripped.strippedColumns, file),
      catch: (cause) => (cause instanceof ModelSyntaxError ? cause : syntaxError(cause, file)),
    })
    if (changes.length > 0) {
      stripped = editModule(stripped, changes)
      program = yield* parseJs()
    }
  }

  const requests: ModuleRequest[] = []
  const edits: Edit[] = []

  const module: ModelModule = {
    ...stripped,
    program,
    requests,
    exports: new Set(program.body.flatMap(declaredExports)),
  }

  for (const node of program.body) {
    const request = moduleRequest(node, module)

    if (request === undefined) {
      continue
    }

    if (isInlineTypeOnly(node, module, source)) {
      edits.push(blank(module.js, node.start, node.end))
      continue
    }

    const { specifier, location } = request

    if (!relativeSpecifier.test(specifier)) {
      return yield* unsupportedImport(specifier, location, "Unsupported runtime import")
    }

    if (file === undefined) {
      return yield* unsupportedImport(specifier, location, "A source string has no file path to resolve")
    }

    requests.push(request)
  }

  const scoped = usingDeclaration(program)

  if (scoped !== undefined) {
    return yield* new ModelSyntaxError({
      location: locationOf(scoped, module),
      message: `ForkCheck can't run \`${scoped.kind}\` because its VM never disposes the value. Release it in a finally block instead.`,
    })
  }

  const dynamic = dynamicImport(program, module)

  if (dynamic !== undefined) {
    return yield* dynamic
  }

  return { ...module, js: applyEdits(module.js, edits) }
})
