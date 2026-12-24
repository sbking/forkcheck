import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Console, Data, Effect, Option, pipe, Predicate, Result, Runtime, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { diagnostic, quoteShellArg, UnexpectedError } from "./cli-diagnostics.ts"
import type { CliFailure } from "./cli-diagnostics.ts"
import { initProject } from "./cli-init.ts"
import { UnknownModelError } from "./domain/errors/unknown-model-error.ts"
import { Variant } from "./domain/model.ts"
import type { CheckOptionsInput, ReplayOptions, VmKind } from "./domain/model.ts"
import type { CheckResult, CheckStatus } from "./domain/result.ts"
import { formatResult } from "./format-result.ts"
import { agentGuide } from "./guest/search.guest.bundle.ts"
import { findScenario, scenarios, variantOf } from "./models/index.ts"
import { ForkCheckNodeLayer } from "./node.ts"
import { ForkCheckEngine } from "./services/fork-check-engine.ts"

type Status = CheckStatus | "ERROR"

const exitCodes: Record<Status, number> = { PASS: 0, COUNTEREXAMPLE: 1, TRUNCATED: 2, VACUOUS: 2, ERROR: 3 }

const severity: readonly Status[] = ["ERROR", "COUNTEREXAMPLE", "TRUNCATED", "VACUOUS", "PASS"]

class VerdictExit extends Data.TaggedError("VerdictExit")<{ readonly code: number }> {
  override readonly [Runtime.errorExitCode]: number = this.code
  override readonly [Runtime.errorReported] = false
}

const exit = (status: Status) =>
  status === "PASS" ? Effect.void : Effect.fail(new VerdictExit({ code: exitCodes[status] }))

const searchFlags = {
  vm: Flag.Literals("vm", ["auto", "ts", "rust"]).pipe(
    Flag.withDescription("ForkScript VM to run the search on"),
    Flag.withDefault("auto")
  ),
  microtaskOrder: Flag.Literals("microtask-order", ["fifo", "adversarial"]).pipe(
    Flag.withDescription("Default Promise job order. Adversarial mode can reorder settled jobs."),
    Flag.optional
  ),
  strategy: Flag.Literals("strategy", ["hybrid", "bfs", "dfs"]).pipe(
    Flag.withDescription(
      "hybrid searches shallow layers then uses DFS. Use bfs for a shortest path or dfs for depth first."
    ),
    Flag.withDefault("hybrid")
  ),
  timeoutMs: Flag.Int("timeout-ms").pipe(Flag.withDescription("VM timeout in milliseconds"), Flag.optional),
  maxLiveObjects: Flag.Int("max-live-objects").pipe(Flag.withDescription("VM live-object limit"), Flag.optional),
  seed: Flag.Int("seed").pipe(Flag.withDescription("Math.random seed (default 0)"), Flag.optional),
  nowMs: Flag.Int("now-ms").pipe(Flag.withDescription("Fixed Unix time in milliseconds (default 0)"), Flag.optional),
  allowVacuous: Flag.Boolean("allow-vacuous").pipe(
    Flag.withDescription("Accept all-pruned searches"),
    Flag.withDefault(false)
  ),
  maxBranches: Flag.Int("max-branches").pipe(Flag.withDescription("Branch budget"), Flag.optional),
  maxDepth: Flag.Int("max-depth").pipe(Flag.withDescription("Decision depth limit"), Flag.optional),
  maxCounterexamples: Flag.Int("max-counterexamples").pipe(
    Flag.withDescription("Counterexamples to collect with --all"),
    Flag.optional
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Keep searching after the first counterexample"),
    Flag.withDefault(false)
  ),
  recordTree: Flag.Boolean("record-tree").pipe(
    Flag.withDescription("Include the decision tree in --json output"),
    Flag.withDefault(false)
  ),
  json: Flag.Boolean("json").pipe(Flag.withDescription("Print the result as JSON"), Flag.withDefault(false)),
  replay: Flag.String("replay").pipe(
    Flag.withDescription("Replay one branch by its comma-separated decisions, as a counterexample prints them"),
    Flag.withSchema(
      Schema.String.pipe(
        Schema.check(Schema.isPattern(/^(?:\d+(?:,\d+)*)?$/u, { message: "Expected comma-separated decision indices" }))
      )
    ),
    Flag.optional
  ),
}

interface SearchFlags {
  readonly vm: VmKind
  readonly microtaskOrder: Option.Option<"fifo" | "adversarial">
  readonly strategy: "hybrid" | "bfs" | "dfs"
  readonly allowVacuous: boolean
  readonly maxLiveObjects: Option.Option<number>
  readonly seed: Option.Option<number>
  readonly nowMs: Option.Option<number>
  readonly timeoutMs: Option.Option<number>
  readonly maxBranches: Option.Option<number>
  readonly maxDepth: Option.Option<number>
  readonly maxCounterexamples: Option.Option<number>
  readonly all: boolean
  readonly recordTree: boolean
  readonly json: boolean
  readonly replay: Option.Option<string>
}

const replayOptionsOf = (flags: SearchFlags): ReplayOptions => ({
  vm: flags.vm,
  ...(Option.isSome(flags.microtaskOrder) ? { microtaskOrder: flags.microtaskOrder.value } : {}),
  ...(Option.isSome(flags.seed) ? { seed: flags.seed.value } : {}),
  ...(Option.isSome(flags.nowMs) ? { nowMs: flags.nowMs.value } : {}),
  ...(Option.isSome(flags.timeoutMs) ? { timeoutMs: flags.timeoutMs.value } : {}),
  ...(Option.isSome(flags.maxLiveObjects) ? { maxLiveObjects: flags.maxLiveObjects.value } : {}),
})

const checkOptionsOf = (flags: SearchFlags): CheckOptionsInput => {
  const chosen: CheckOptionsInput = {
    ...replayOptionsOf(flags),
    strategy: flags.strategy,
    allowVacuous: flags.allowVacuous,
    findAll: flags.all,
    recordTree: flags.recordTree,
  }

  const withBranches: CheckOptionsInput = Option.match(flags.maxBranches, {
    onNone: () => chosen,
    onSome: (maxBranches) => ({ ...chosen, maxBranches }),
  })

  const withDepth: CheckOptionsInput = Option.match(flags.maxDepth, {
    onNone: () => withBranches,
    onSome: (maxDepth) => ({ ...withBranches, maxDepth }),
  })

  return Option.match(flags.maxCounterexamples, {
    onNone: () => withDepth,
    onSome: (maxCounterexamples) => ({ ...withDepth, maxCounterexamples }),
  })
}

const replayDecisionsOf = (text: string): number[] => (text === "" ? [] : text.split(",").map(Number))

interface CheckTarget {
  readonly name: string
  readonly command: string
  readonly run: Effect.Effect<CheckResult, CliFailure>
  readonly source?: string
}

const report = Effect.fnUntraced(function* report(flags: SearchFlags, targets: readonly CheckTarget[]) {
  const counts: Record<Status, number> = { PASS: 0, COUNTEREXAMPLE: 0, TRUNCATED: 0, VACUOUS: 0, ERROR: 0 }
  const multiple = targets.length > 1
  let reportedFallback = false

  const runTarget = Effect.fnUntraced(function* runTarget(target: CheckTarget) {
    const outcome = yield* Effect.result(
      target.run.pipe(Effect.catchDefect((cause) => Effect.fail(UnexpectedError.of(cause))))
    )
    const heading = multiple ? `${target.name}\n` : ""

    const effectiveVm = Result.isSuccess(outcome)
      ? outcome.success.vm
      : "vm" in outcome.failure
        ? outcome.failure.vm
        : undefined
    if (flags.vm === "auto" && effectiveVm === "ts" && !reportedFallback) {
      reportedFallback = true
      yield* Console.error("Rust runner unavailable. Using the TypeScript VM.")
    }

    if (Result.isFailure(outcome)) {
      counts.ERROR += 1
      const error = yield* diagnostic(outcome.failure, target.source)

      if (!flags.json) {
        yield* Console.error(heading + (effectiveVm ? `VM: ${effectiveVm}\n` : "") + error)
      }

      return { status: "ERROR" as const, error, ...(effectiveVm ? { vm: effectiveVm } : {}) }
    }

    const result = outcome.success
    counts[result.status] += 1

    if (!flags.json) {
      const vm = ` --vm ${result.vm}`
      const order = Option.getOrUndefined(flags.microtaskOrder) ?? result.microtaskOrder
      const microtasks = order && order !== "mixed" ? ` --microtask-order ${order}` : ""
      const timeout = Option.isSome(flags.timeoutMs) ? ` --timeout-ms ${flags.timeoutMs.value}` : ""
      const objects = Option.isSome(flags.maxLiveObjects) ? ` --max-live-objects ${flags.maxLiveObjects.value}` : ""

      const seed = Option.isSome(flags.seed) ? ` --seed ${flags.seed.value}` : ""
      const clock = Option.isSome(flags.nowMs) ? ` --now-ms=${flags.nowMs.value}` : ""
      const formatted = formatResult(
        result,
        (decisions) =>
          `forkcheck ${target.command}${vm}${seed}${clock}${timeout}${objects}${microtasks} --replay ${quoteShellArg(decisions)}`
      )

      yield* Console.log(heading + formatted)
    }

    return result
  })

  const results = yield* pipe(targets, Effect.forEach(runTarget))

  const status = severity.find((kind) => counts[kind] > 0) ?? "PASS"

  if (flags.json) {
    const output = multiple
      ? { status, counts, results: results.map((result, index) => ({ file: targets[index]?.name, ...result })) }
      : results[0]

    yield* Console.log(JSON.stringify(output, null, 2))
  } else if (multiple) {
    yield* Console.log(
      `\n${targets.length} files · ${counts.PASS} passed · ${counts.COUNTEREXAMPLE} with counterexamples · ${counts.TRUNCATED} truncated${counts.VACUOUS ? ` · ${counts.VACUOUS} vacuous` : ""} · ${counts.ERROR} errors`
    )
  }

  return yield* exit(status)
})

// A leading dash would turn the file into a flag in the printed replay command.
const fileArgument = (file: string) => quoteShellArg(file.startsWith("-") ? `./${file}` : file)

const check = Command.make(
  "check",
  {
    ...searchFlags,
    files: Argument.String("model").pipe(Argument.withDescription("Paths to JS or TS models"), Argument.atLeast(1)),
  },
  Effect.fnUntraced(function* check(flags) {
    const engine = yield* ForkCheckEngine

    const targets = flags.files.map((file) => ({
      name: file,
      command: `check ${fileArgument(file)}`,
      run: Option.match(flags.replay, {
        onNone: () => engine.checkFile(file, checkOptionsOf(flags)),
        onSome: (text) => engine.replayFile(file, replayDecisionsOf(text), replayOptionsOf(flags)),
      }),
    }))

    return yield* report(flags, targets)
  })
).pipe(Command.withDescription("Explore one or more model files. You can omit the word check."))

const scenarioOptions = {
  id: Argument.String("id").pipe(Argument.withDescription("Scenario ID from forkcheck list")),
  variant: Flag.Literals("variant", Variant.literals).pipe(
    Flag.withDescription("Select the buggy or fixed model"),
    Flag.withDefault("buggy")
  ),
}

const unknownModel = (id: string) => new UnknownModelError({ id, message: `No scenario named "${id}"` })

const scenario = Command.make(
  "scenario",
  { ...searchFlags, ...scenarioOptions },
  Effect.fnUntraced(function* scenario(flags) {
    const engine = yield* ForkCheckEngine
    const entry = findScenario(flags.id)

    if (Option.isNone(entry)) {
      return yield* report(flags, [{ name: flags.id, command: "", run: Effect.fail(unknownModel(flags.id)) }])
    }

    const { source } = variantOf(entry.value, flags.variant)

    const run = Option.match(flags.replay, {
      onNone: () => engine.checkSource(source, checkOptionsOf(flags)),
      onSome: (text) => engine.replay(source, replayDecisionsOf(text), replayOptionsOf(flags)),
    })

    return yield* report(flags, [
      {
        name: flags.id,
        command: `scenario ${flags.id} --variant ${flags.variant}`,
        run,
        source,
      },
    ])
  })
).pipe(Command.withDescription("Check a built-in scenario"))

const list = Command.make("list", {}, () =>
  Console.log(
    scenarios.map((entry) => `${entry.meta.id.padEnd(16)} ${entry.meta.name}: ${entry.meta.blurb}`).join("\n")
  )
).pipe(Command.withDescription("List the built-in scenarios"))

const show = Command.make(
  "show",
  scenarioOptions,
  Effect.fnUntraced(function* show({ id, variant }) {
    const entry = yield* Effect.fromOption(findScenario(id), () => unknownModel(id))

    yield* Console.log(variantOf(entry, variant).source.trimEnd())
  })
).pipe(Command.withDescription("Print a built-in model's source"))

const init = Command.make(
  "init",
  {
    dir: Argument.String("dir").pipe(Argument.withDefault(".")),
    skill: Flag.Boolean("skill").pipe(
      Flag.withDescription("Install .agents/skills/forkcheck/SKILL.md"),
      Flag.withDefault(false)
    ),
    agentsMd: Flag.Boolean("agents-md").pipe(
      Flag.withDescription("Append ForkCheck instructions to AGENTS.md once"),
      Flag.withDefault(false)
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Replace the starter and any requested skill"),
      Flag.withDefault(false)
    ),
  },
  initProject
).pipe(Command.withDescription("Create a runnable example.forkcheck.ts"))

const guide = Command.make("guide", {}, () => Console.log(agentGuide.trimEnd())).pipe(
  Command.withDescription("Print the offline agent skill (alias --agent-guide)")
)

export const forkcheck = Command.make("forkcheck").pipe(
  Command.withDescription("Check concurrent JS and TS models. Run forkcheck <file.ts...> [flags] or choose a command."),
  Command.withExamples([
    { command: "forkcheck scenario fencing-lock", description: "Reproduce a stale write" },
    { command: "forkcheck init --skill", description: "Create a starter and install the agent guide" },
    { command: "forkcheck example.forkcheck.ts", description: "Check the starter" },
  ]),
  Command.withSubcommands([check, scenario, list, show, init, guide])
)

const subcommands = new Set(["check", "scenario", "list", "show", "init", "guide"])

const argumentsOf = (argv: readonly string[]): readonly string[] => {
  const [first, ...rest] = argv

  if (first === undefined) {
    return ["--help"]
  }

  if (first === "--agent-guide") {
    return ["guide", ...rest]
  }

  return first.startsWith("-") || subcommands.has(first) ? argv : ["check", ...argv]
}

const kebab = (name: string) => name.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)

const longFlags = [
  ...Object.keys(searchFlags).map(kebab),
  "variant",
  "skill",
  "agents-md",
  "force",
  "help",
  "version",
  "agent-guide",
  "completions",
  "log-level",
  "wizard",
]

const lettersOf = (name: string) => name.toLowerCase().replaceAll("-", "")

/**
 * Explains a long flag written with one dash. The parser would read it as several short flags, so `-vm ts` would print
 * the version, exit 0 and check nothing.
 */
const singleDashProblem = (argv: readonly string[]): string | undefined => {
  const end = argv.indexOf("--")
  const flags = end === -1 ? argv : argv.slice(0, end)
  const typo = flags.find(
    (arg) => /^-[^-]./su.test(arg) && !/^-(?:[hv]+|help|version)$/u.test(arg) && Number.isNaN(Number(arg))
  )

  if (typo === undefined) {
    return undefined
  }

  const [, name = "", value = ""] = /^-([^=]*)(.*)$/su.exec(typo) ?? []
  const flag = longFlags.find((known) => lettersOf(known) === lettersOf(name))

  return flag === undefined
    ? `Unrecognized flag: ${typo}. Flags start with two dashes. Run forkcheck --help to list them, or write ./${typo} for a file.`
    : `Unrecognized flag: ${typo}. Did you mean --${flag}${value}?`
}

export const runForkCheck = (argv: readonly string[], version: string): void => {
  const problem = singleDashProblem(argv)

  const command =
    problem === undefined
      ? Command.runWith(forkcheck, { version })(argumentsOf(argv))
      : Console.error(problem).pipe(Effect.andThen(exit("ERROR")))

  const program = command.pipe(
    Effect.catchTags({
      UnknownModelError: (failure) =>
        diagnostic(failure).pipe(Effect.flatMap(Console.error), Effect.andThen(exit("ERROR"))),
      ModelFileError: (failure) =>
        Console.error(`${failure._tag}: ${failure.message}`).pipe(Effect.andThen(exit("ERROR"))),
      PlatformError: (failure) =>
        Console.error(`${failure._tag}: ${failure.message}`).pipe(Effect.andThen(exit("ERROR"))),
    }),
    Effect.provide(ForkCheckNodeLayer),
    // The default for a crash is a log on stdout and exit code 1, which means a counterexample.
    Effect.catchDefect((cause) => Console.error(UnexpectedError.of(cause).message).pipe(Effect.andThen(exit("ERROR")))),
    Effect.mapError((failure) => (Predicate.isTagged(failure, "VerdictExit") ? failure : new VerdictExit({ code: 3 })))
  )

  NodeRuntime.runMain(program, {
    // A nonzero code exits at once, which drops whatever a pipe has not taken yet. Let stdout drain first.
    teardown: (result, onExit) =>
      Runtime.defaultTeardown(result, (code) => process.stdout.write("", () => onExit(code))),
  })
}
