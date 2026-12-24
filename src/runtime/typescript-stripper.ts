import type { ExportDefaultDeclaration, ExportNamedDeclaration, Program } from "acorn"
import { Context, Effect, Layer } from "effect"
import { transform } from "sucrase"

import { CallSiteInsertion } from "./call-site-insertion.ts"
import { callSiteEdits, checkedModel, functionNamed, isFunctionNode } from "./call-site-instrumentation.ts"
import type { CallSiteHook, Edit, FunctionNode } from "./call-site-instrumentation.ts"
import { bindDefaultExpression, freshName } from "./default-binding.ts"
import type { ModelCompileError } from "./errors.ts"
import { MissingModelExportError } from "./missing-model-export-error.ts"
import { ModelFactory } from "./model-factory.ts"
import {
  applyEdits,
  blank,
  blankStatement,
  exportedName,
  locationOf,
  parseModelModule,
  syntaxError,
} from "./model-module.ts"
import type { ModelModule, ModelModules } from "./model-module.ts"
import type { ModelSyntaxError } from "./model-syntax-error.ts"
import { bundleModules } from "./module-bundle.ts"

export type { CallSiteHook } from "./call-site-instrumentation.ts"

export interface ModelFactoryOptions {
  readonly modules?: ModelModules | undefined
  readonly callSiteHook?: CallSiteHook | undefined
}

const stripSync = (source: string): string =>
  transform(source, { transforms: ["typescript"], disableESTransforms: true }).code

interface ModelRewrite {
  readonly js: string
  readonly binding: string
  readonly edits: Edit[]
  readonly insertions: CallSiteInsertion[]
  defaultEntry: string | undefined
  modelEntry: string | undefined
  defaultFunction: FunctionNode | undefined
  defaultReference: string | undefined
}

const rewriteNamedExport = (rewrite: ModelRewrite, node: ExportNamedDeclaration) => {
  const { declaration } = node

  if (declaration !== null && declaration !== undefined) {
    rewrite.edits.push(blank(rewrite.js, node.start, declaration.start))

    if (declaration.type === "FunctionDeclaration" && declaration.id.name === "model") {
      rewrite.modelEntry = "model"
    }

    return
  }

  for (const specifier of node.specifiers) {
    const exported = exportedName(specifier.exported)

    if (exported === "default") {
      rewrite.defaultEntry = exportedName(specifier.local)
    } else if (exported === "model") {
      rewrite.modelEntry = exportedName(specifier.local)
    }
  }

  rewrite.edits.push(blankStatement(rewrite.js, node.start, node.end))
}

const rewriteDefaultExport = (rewrite: ModelRewrite, node: ExportDefaultDeclaration) => {
  const { declaration } = node

  if (
    (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") &&
    declaration.id !== null
  ) {
    rewrite.edits.push(blank(rewrite.js, node.start, declaration.start))
    rewrite.defaultEntry = declaration.id.name

    return
  }

  if (declaration.type === "Identifier") {
    rewrite.defaultReference = declaration.name
  } else if (isFunctionNode(declaration)) {
    rewrite.defaultFunction = declaration
  }

  const { edits, insertions } = bindDefaultExpression(rewrite.js, node, rewrite.binding)
  rewrite.edits.push(...edits)
  rewrite.insertions.push(...insertions)
  rewrite.defaultEntry = rewrite.binding
}

const entryFunctionOf = (rewrite: ModelRewrite, program: Program, entryName: string): FunctionNode | undefined => {
  if (entryName !== rewrite.binding) {
    return functionNamed(program, entryName)
  }

  return rewrite.defaultReference === undefined
    ? rewrite.defaultFunction
    : functionNamed(program, rewrite.defaultReference)
}

/** Whether the model is declared here. A re-exported one isn't, even if this file declares something with its name. */
const exportsOwnModel = ({ exports, program }: ModelModule): boolean => {
  const name = exports.has("default") ? "default" : "model"

  return (
    exports.has(name) &&
    !program.body.some(
      (node) =>
        node.type === "ExportNamedDeclaration" &&
        node.source &&
        node.specifiers.some(({ exported }) => exportedName(exported) === name)
    )
  )
}

const missingEntry = (module: ModelModule, conflict = false) =>
  new MissingModelExportError({
    message: conflict
      ? "More than one `export *` supplies `model`, so JavaScript exports neither. Export the one you want by name."
      : "Export a synchronous model as default or as a named `model` function.",
    location: locationOf(module.program.body[0] ?? module.program, module),
  })

const rewriteModel = Effect.fnUntraced(function* rewriteModel(module: ModelModule, options: ModelFactoryOptions) {
  const { js, program, strippedColumns } = module

  const rewrite: ModelRewrite = {
    js,
    binding: freshName("__forkcheckModel", [js]),
    edits: [],
    insertions: [],
    defaultEntry: undefined,
    modelEntry: undefined,
    defaultFunction: undefined,
    defaultReference: undefined,
  }

  for (const node of program.body) {
    if (node.type === "ExportNamedDeclaration") {
      rewriteNamedExport(rewrite, node)
    } else if (node.type === "ExportDefaultDeclaration") {
      rewriteDefaultExport(rewrite, node)
    }
  }

  const entryName = rewrite.defaultEntry ?? rewrite.modelEntry ?? "model"
  const entry = exportsOwnModel(module) ? entryFunctionOf(rewrite, program, entryName) : undefined
  const entryLocation = locationOf(entry ?? program.body[0] ?? program, module)
  const modules = module.requests.length === 0 ? undefined : options.modules
  const guards = options.callSiteHook?.includeSite ? `${rewrite.binding}Sites` : ""
  const edits =
    entry === undefined || options.callSiteHook === undefined
      ? []
      : callSiteEdits(entry, js, options.callSiteHook, program, guards)
  const { callSiteHook } = options
  const wrap = (model: string) =>
    callSiteHook?.includeSite && edits.length > 0 ? checkedModel(model, callSiteHook) : model
  const callSites = edits.map(
    ({ line, column, start, end, text }) => new CallSiteInsertion({ line, column, length: text.length - (end - start) })
  )

  if (modules !== undefined) {
    const result = yield* bundleModules(module, modules, { edits, insertions: callSites }, wrap, guards)

    if (result.entry !== "found") {
      return yield* missingEntry(module, result.entry === "conflict")
    }

    return new ModelFactory({
      source: result.source,
      lineOffset: result.lineOffset,
      modules: result.modules,
      entryName,
      entryLocation,
    })
  }

  if (rewrite.defaultEntry === undefined && !module.exports.has("model")) {
    return yield* missingEntry(module)
  }

  const insertions = [...rewrite.insertions, ...callSites].toSorted(
    (left, right) => left.line - right.line || left.column - right.column
  )

  const required = {
    source: `function(${guards}) {\n${applyEdits(js, [...rewrite.edits, ...edits])}\n;return ${wrap(entryName)};\n}`,
    entryName,
    entryLocation,
    lineOffset: 1,
  }

  const withInsertions =
    insertions.length === 0 && options.callSiteHook === undefined ? required : { ...required, insertions }

  return new ModelFactory(strippedColumns.length === 0 ? withInsertions : { ...withInsertions, strippedColumns })
})

export class TypeScriptStripper extends Context.Service<
  TypeScriptStripper,
  {
    readonly strip: (source: string) => Effect.Effect<string, ModelSyntaxError>
    readonly modelFactory: (
      source: string,
      options?: ModelFactoryOptions
    ) => Effect.Effect<ModelFactory, ModelCompileError>
  }
>()("forkcheck/TypeScriptStripper") {
  static readonly layer: Layer.Layer<TypeScriptStripper> = Layer.succeed(TypeScriptStripper, {
    strip: (source) => Effect.try({ try: () => stripSync(source), catch: (cause) => syntaxError(cause) }),
    modelFactory: Effect.fn("TypeScriptStripper.modelFactory")(function* compileModelFactory(
      source: string,
      options: ModelFactoryOptions = {}
    ) {
      const module = yield* parseModelModule(source, options.modules?.entry)

      return yield* rewriteModel(module, options)
    }),
  })
}
