import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

import { CheckResult } from "../src/domain/result.ts"
import { agentGuide, exampleSource, fencingLockFixedSource } from "../src/guest/search.guest.bundle.ts"

const runCli = Effect.fnUntraced(function* runCli(args: readonly string[], env: Record<string, string> = {}) {
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const cli = yield* path.fromFileUrl(new URL("../dist/cli.js", import.meta.url))
  const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [cli, ...args], { env, extendEnv: true }))

  return yield* Effect.all(
    {
      stdout: Stream.mkString(Stream.decodeText(handle.stdout)),
      stderr: Stream.mkString(Stream.decodeText(handle.stderr)),
      exitCode: handle.exitCode.pipe(Effect.map(Number)),
    },
    { concurrency: "unbounded" }
  )
}, Effect.scoped)

layer(NodeServices.layer)("forkcheck CLI", (it) => {
  it.effect("reports a counterexample with a replay command that reproduces it", () =>
    Effect.gen(function* reportsCounterexampleReplayCommandReproduces() {
      const found = yield* runCli(["scenario", "fencing-lock"])
      assert.strictEqual(found.exitCode, 1, found.stderr)
      assert.include(found.stdout, "COUNTEREXAMPLE FOUND")
      assert.include(found.stdout, "[writerA] pauses for GC (line 37)")
      assert.include(found.stdout, "locals: token=1")
      assert.include(found.stdout, "storageFence: 2 → 1")
      assert.include(found.stdout, "✗ Storage accepted stale token 1 after fence 2 (line 25)")
      assert.include(found.stdout, "assertion failed: Storage accepted stale token")
      const replayLine = found.stdout.split("\n").find((line) => line.startsWith("Replay: "))
      assert.isDefined(replayLine)
      const [, decisions] = replayLine.split("--replay ")
      assert.isDefined(decisions)
      assert.match(decisions, /^\d+(?:,\d+)*$/u)

      const replayed = yield* runCli(["scenario", "fencing-lock", "--replay", decisions, "--json"])
      assert.strictEqual(replayed.exitCode, 1, replayed.stderr)
      const result = yield* Schema.decodeEffect(Schema.fromJsonString(CheckResult))(replayed.stdout)
      assert.strictEqual(result.metrics.branches, 1)
      assert.strictEqual(result.counterexamples[0]?.decisions.join(","), decisions)
    })
  )

  it.effect("passes a fixed scenario with exit code 0 and JSON output", () =>
    Effect.gen(function* passesFixedScenarioExitCode() {
      const fixed = yield* runCli(["scenario", "fencing-lock", "--variant", "fixed", "--json"])
      assert.strictEqual(fixed.exitCode, 0, fixed.stderr)
      const result = yield* Schema.decodeEffect(Schema.fromJsonString(CheckResult))(fixed.stdout)
      assert.strictEqual(result.status, "PASS")
    })
  )

  it.effect("checks model files and exits 2 when a budget truncates the search", () =>
    Effect.gen(function* checksModelFilesAndTruncates() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = path.join(dir, "three-flips.ts")
      yield* fs.writeFileString(file, "export default function model(m) { m.maybe('a'); m.maybe('b'); m.maybe('c') }\n")
      const truncated = yield* runCli(["check", file, "--max-branches", "2"])
      assert.strictEqual(truncated.exitCode, 2, truncated.stderr)
      assert.include(truncated.stdout, "Bound reached: maxBranches")

      const missing = yield* runCli(["check", path.join(dir, "missing.ts")])
      assert.strictEqual(missing.exitCode, 3)
      assert.include(missing.stderr, "ModelFileError")
    }).pipe(Effect.scoped)
  )

  it.effect("explains how to build the Rust runner when it is missing", () =>
    Effect.gen(function* explainsHowBuildRustRunner() {
      const rust = yield* runCli(["scenario", "fencing-lock", "--variant", "fixed", "--vm", "rust"], {
        FORKCHECK_RUST_RUNNER: "/nonexistent/forkcheck-rust-runner",
      })

      assert.strictEqual(rust.exitCode, 3)
      assert.include(rust.stderr, "pnpm run build:rust")
      assert.include(rust.stderr, "--vm ts")
      assert.include(rust.stderr, "FORKCHECK_RUST_RUNNER")
    })
  )

  it.effect("lists the scenario catalog", () =>
    Effect.gen(function* listsScenarioCatalog() {
      const listed = yield* runCli(["list"])
      assert.strictEqual(listed.exitCode, 0, listed.stderr)
      assert.strictEqual(listed.stdout.trim().split("\n").length, 8)
      assert.include(listed.stdout, "fencing-lock")
    })
  )

  it.effect("prints the exact guide, alias, and selected scenario source", () =>
    Effect.gen(function* offlineGuide() {
      const guide = yield* runCli(["guide"])
      const alias = yield* runCli(["--agent-guide"])
      const show = yield* runCli(["show", "fencing-lock", "--variant", "fixed"])
      assert.strictEqual(guide.exitCode, 0, guide.stderr)
      assert.strictEqual(guide.stdout, agentGuide)
      assert.deepStrictEqual(alias, guide)
      assert.strictEqual(show.exitCode, 0, show.stderr)
      assert.strictEqual(show.stdout, fencingLockFixedSource)
    })
  )

  it.effect("initializes a working model, guards existing work, and appends agent instructions only once", () =>
    Effect.gen(function* scaffold() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const dir = path.join(root, "model folder")
      const file = path.join(dir, "example.forkcheck.ts")
      const skill = path.join(dir, ".agents/skills/forkcheck/SKILL.md")
      const agents = path.join(dir, "AGENTS.md")
      const created = yield* runCli(["init", dir, "--skill"])
      assert.strictEqual(created.exitCode, 0, created.stderr)
      assert.include(created.stdout, `npx forkcheck '${file}'`)
      assert.strictEqual(yield* fs.readFileString(file), exampleSource)
      assert.strictEqual(yield* fs.readFileString(skill), agentGuide)
      assert.isFalse(yield* fs.exists(agents))
      const example = yield* runCli([file])
      assert.strictEqual(example.exitCode, 1, example.stderr)
      assert.include(example.stdout, "One increment was lost")
      assert.include(example.stdout, `Replay: forkcheck check '${file}' --replay `)

      yield* fs.writeFileString(file, "my edits")
      yield* fs.writeFileString(agents, "existing instructions\n")
      const guarded = yield* runCli(["init", dir, "--agents-md"])
      assert.strictEqual(guarded.exitCode, 3)
      assert.include(guarded.stderr, "--force")
      assert.strictEqual(yield* fs.readFileString(file), "my edits")
      assert.strictEqual(yield* fs.readFileString(agents), "existing instructions\n")

      for (const attempt of [1, 2]) {
        const forced = yield* runCli(["init", dir, "--agents-md", "--force"])
        assert.strictEqual(forced.exitCode, 0, `attempt ${attempt}: ${forced.stderr}`)
      }

      const merged = yield* fs.readFileString(agents)
      assert.isTrue(merged.startsWith("existing instructions\n"))
      assert.strictEqual(merged.split("## ForkCheck").length, 2)
      assert.strictEqual(yield* fs.readFileString(file), exampleSource)
    }).pipe(Effect.scoped)
  )

  it.effect("checks all files and gives an error precedence over a counterexample, truncation and pass", () =>
    Effect.gen(function* precedence() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()
      const pass = path.join(dir, "pass.ts")
      const cut = path.join(dir, "cut.ts")
      const failure = path.join(dir, "bug.ts")
      const invalid = path.join(dir, "invalid.ts")
      yield* fs.writeFileString(pass, "export default m => m.assert(true, 'ok')")
      yield* fs.writeFileString(cut, "export default m => m.maybe('branch')")
      yield* fs.writeFileString(failure, "export default m => m.assert(false, 'bug')")
      yield* fs.writeFileString(invalid, 'import fs from "node:fs"\nexport default m => m.step("hi")')
      const bound = ["--max-branches", "1"]
      const truncated = yield* runCli([pass, cut, ...bound])
      assert.strictEqual(truncated.exitCode, 2, truncated.stderr)
      const counterexample = yield* runCli(["check", pass, failure, cut, ...bound])
      assert.strictEqual(counterexample.exitCode, 1, counterexample.stderr)
      assert.include(counterexample.stdout, "3 files · 1 passed · 1 with counterexamples · 1 truncated · 0 errors")
      assert.include(counterexample.stdout, "--replay ''")
      const mixed = yield* runCli([invalid, failure, pass, cut, ...bound, "--json"])
      assert.strictEqual(mixed.exitCode, 3, mixed.stderr)
      assert.strictEqual(mixed.stderr, "")

      const batch = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            status: Schema.String,
            results: Schema.Array(Schema.Struct({ file: Schema.String, status: Schema.String })),
          })
        )
      )(mixed.stdout)

      assert.strictEqual(batch.status, "ERROR")
      assert.deepStrictEqual(
        batch.results.map((item) => item.status),
        ["ERROR", "COUNTEREXAMPLE", "PASS", "TRUNCATED"]
      )
    }).pipe(Effect.scoped)
  )

  it.effect("shows original files, carets, and concrete fixes for common model errors", () =>
    Effect.gen(function* diagnostics() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()

      const cases = [
        ["syntax", "export const n = 1\nconst x = ;\nexport default function model() {}", "2:11", "Unexpected token"],
        ["async", "export default async function model() {}", "1:16", "check.exploreAsync("],
        ["yield", "export default function model(m) {\n  m.yield()\n}", "2:3", "check.spawn("],
        ["enum", "enum Color { Red }\nexport default () => Color.Red", "1:1", "as const"],
        ["namespace", "namespace A { export const k = 1 }", "1:1", "erasable TypeScript"],
        ["missing", "const x = 0", "1:1", "export default function model(check: CheckAPI)"],
      ] as const

      const files: string[] = []

      for (const [name, source] of cases) {
        const file = path.join(dir, `${name}.ts`)
        yield* fs.writeFileString(file, source)
        files.push(file)
      }

      const result = yield* runCli(files)
      assert.strictEqual(result.exitCode, 3)

      for (const [name, , location, hint] of cases) {
        assert.include(result.stderr, `${name}.ts:${location}`)
        assert.include(result.stderr, hint)
      }

      assert.include(
        result.stderr,
        "  1 | export const n = 1\n> 2 | const x = ;\n    |           ^\n  3 | export default"
      )
    }).pipe(Effect.scoped)
  )
})
