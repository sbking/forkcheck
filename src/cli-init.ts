import { Console, Effect, FileSystem, Path } from "effect"

import { quoteShellArg } from "./cli-diagnostics.ts"
import { ModelFileError } from "./domain/errors/model-file-error.ts"
import { agentGuide, exampleSource } from "./guest/search.guest.bundle.ts"

const instructions = [
  "## ForkCheck",
  "",
  "For concurrency or retry changes, run `npx forkcheck guide`. Model the invariant in a `*.forkcheck.ts` file,",
  "replay the counterexample, then fix the cause and rerun the full search without weakening the assertion.",
  "",
].join("\n")

interface InitOptions {
  readonly dir: string
  readonly force: boolean
  readonly skill: boolean
  readonly agentsMd: boolean
}

export const initProject = Effect.fnUntraced(function* initProject(options: InitOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const example = path.join(options.dir, "example.forkcheck.ts")
  const files = [{ file: example, contents: exampleSource }]

  if (options.skill) {
    files.push({ file: path.join(options.dir, ".agents/skills/forkcheck/SKILL.md"), contents: agentGuide })
  }

  for (const { file } of files) {
    if (!options.force && (yield* fs.exists(file))) {
      return yield* new ModelFileError({
        path: file,
        message: `${file} already exists. Choose another directory or pass --force to replace the starter and requested skill.`,
      })
    }
  }

  for (const { file, contents } of files) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, contents, { flag: options.force ? "w" : "wx" })
    yield* Console.log(`Wrote ${file}`)
  }

  if (options.agentsMd) {
    const file = path.join(options.dir, "AGENTS.md")
    const current = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : ""

    if (!current.includes(instructions.trimEnd())) {
      const space = current.length === 0 ? "" : "\n\n"
      yield* fs.writeFileString(file, space + instructions, { flag: "a" })
      yield* Console.log(`Appended ForkCheck instructions to ${file}`)
    }
  }

  return yield* Console.log(
    `\nRun the starter to reproduce a lost update (expected exit 1):\n  npx forkcheck ${quoteShellArg(example)}\n  npx forkcheck guide`
  )
})
