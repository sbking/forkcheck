import { Data, Effect, FileSystem, Function, Match, Predicate } from "effect"

import type { ModelFileError } from "./domain/errors/model-file-error.ts"
import type { UnknownModelError } from "./domain/errors/unknown-model-error.ts"
import type { SourceLocation } from "./runtime/source-location.ts"
import type { CheckError } from "./services/source-check-engine.ts"

/** A crash inside ForkCheck itself. It must never look like a verdict on the model. */
export class UnexpectedError extends Data.TaggedError("UnexpectedError")<{
  readonly message: string
  readonly cause: unknown
}> {
  static of(cause: unknown) {
    const text = Predicate.isError(cause) ? cause.message : String(cause)
    return new UnexpectedError({ cause, message: `ForkCheck stopped unexpectedly: ${text}` })
  }
}

export type CliFailure = CheckError | ModelFileError | UnknownModelError | UnexpectedError

const safeShellToken = /^[\w./:,-]+$/u

export const quoteShellArg = (value: string): string =>
  safeShellToken.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`

const errorLocation = (error: CliFailure) =>
  Match.value(error).pipe(
    Match.tag("GuestCompileError", "GuestExecutionError", ({ modelLocation }) => modelLocation),
    Match.tag("MissingModelExportError", "ModelSyntaxError", "UnsupportedImportError", ({ location }) => location),
    Match.orElse(Function.constUndefined)
  )

const template = [
  'import type { CheckAPI } from "forkcheck"',
  "",
  "export default function model(check: CheckAPI) {",
  '  check.assert(true, "Replace with your invariant")',
  "}",
].join("\n")

const cleanupTemplate = [
  "const lease = acquire()",
  "try {",
  "  // work that needs the lease",
  "} finally {",
  "  lease.release()",
  "}",
].join("\n")

const hintFor = (error: CliFailure): string | undefined => {
  if (error.message.includes("must be synchronous")) {
    return "Keep the exported model and actor bodies synchronous. Use check.exploreAsync(async () => ..., result => ...) to explore Promise schedules, or check.spawn() with check.yield() for explicit actor interleavings."
  }

  if (error.message.includes("inside a spawned actor")) {
    return 'Move the call into check.spawn("worker", () => { check.yield("after read") }). Use check.join() in the model to wait for completion.'
  }

  if (error.message.includes("must export a function")) {
    return template
  }

  if (Predicate.isTagged(error, "ModelSyntaxError") && error.message.includes("never disposes")) {
    return cleanupTemplate
  }

  return Match.value(error).pipe(
    Match.tag("MissingModelExportError", () => template),
    Match.tag(
      "UnexpectedError",
      () => "This is a bug in ForkCheck. Please report it at https://github.com/sbking/forkcheck/issues."
    ),
    Match.tag(
      "ModelSyntaxError",
      () => "Check the highlighted syntax. Use erasable TypeScript such as types, interfaces and annotations."
    ),
    Match.tag(
      "GuestCompileError",
      () => "Simplify the highlighted code to pure JS or erasable TypeScript. Move host I/O into an in-memory model."
    ),
    Match.tag("UnknownModelError", () => "Run forkcheck list to see the available scenario IDs."),
    Match.orElse(Function.constUndefined)
  )
}

const excerpt = (source: string, { line, column }: SourceLocation): string[] => {
  const lines = source.split(/\r?\n/u)
  const start = Math.max(0, Math.min(line - 2, lines.length - 3))
  const width = String(start + 3).length

  return lines.slice(start, start + 3).flatMap((text, index) => {
    const number = start + index + 1
    const prefix = String(number).padStart(width)
    const row = `${number === line ? ">" : " "} ${prefix} | ${text}`
    const padding = text.slice(0, column).replaceAll(/[^\t]/gu, " ")

    return number === line ? [row, `  ${" ".repeat(width)} | ${padding}^`] : [row]
  })
}

export const diagnostic = Effect.fnUntraced(function* diagnostic(failure: CliFailure, source?: string) {
  const location = errorLocation(failure)
  const [title, ...details] = failure.message.split("\n")
  const summary = `${failure._tag}: ${title}`
  const hint = hintFor(failure)
  const lines: string[] = []

  if (location === undefined) {
    lines.push(summary)
  } else {
    const fs = yield* FileSystem.FileSystem

    const text =
      location.file === undefined
        ? source
        : yield* fs.readFileString(location.file).pipe(Effect.orElseSucceed(() => ""))

    lines.push(`${location.file ?? "model.ts"}:${location.line}:${location.column + 1}  ${summary}`)

    if (text !== undefined && text !== "") {
      lines.push(...excerpt(text, location))
    }
  }

  if (Predicate.isTagged(failure, "UnsupportedImportError")) {
    lines.push(...details)
  }

  if (hint !== undefined) {
    lines.push(hint)
  }

  return lines.join("\n")
})
