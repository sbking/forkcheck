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
  for (const vm of process.env.FORKCHECK_REQUIRE_RUST === "1" ? ["ts", "rust"] : ["ts"]) {
    for (const [name, body, expected] of [
      ["circular data", "const parent={kids:[]}; parent.kids.push({parent})", "circular value"],
      ["function constructors", "function Thing(){}; new Thing()", "only classes can be constructed with new"],
      ["primitive wrappers", "new Number(42)", "new Number(...) is not supported"],
      ["class static blocks", "class A {static { A.n=1 }}", "Class static blocks are not supported"],
      ["a global the VM lacks", "new Proxy({}, {})", "Unknown identifier 'Proxy'"],
      ["a new symbol", 'Symbol("lease")', "Symbol is not callable"],
      ["a missing timer", "setTimeout(() => {}, 0)", "Unknown identifier 'setTimeout'"],
      ["a missing namespace", "Reflect.ownKeys({})", "Unknown identifier 'Reflect'"],
      ["a function the VM lacks", "Object.setPrototypeOf({}, null)", "Object.setPrototypeOf is not a function"],
      ["a misspelled variable", "let count = 1; cuont++", "Unknown identifier 'cuont'"],
    ] as const) {
      it.effect(`reports ${name} after a decision as a VM error on ${vm}`, () =>
        Effect.gen(function* unsupportedOperation() {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped()
          const file = path.join(dir, "limit.ts")
          yield* fs.writeFileString(file, `export default c=>{c.maybe("bit");${body}}`)
          const result = yield* runCli([file, "--vm", vm])
          assert.strictEqual(result.exitCode, 3)
          assert.include(result.stderr, expected)
          assert.notInclude(result.stdout, "COUNTEREXAMPLE")
        })
      )
    }
  }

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

  it.effect("prints all of a large JSON result when it finds counterexamples", () =>
    Effect.gen(function* printsLargeJson() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = path.join(dir, "large.js")
      const bits = Array.from({ length: 7 }, (_, i) => `c.maybe("b${i}")`).join(";")
      yield* fs.writeFileString(file, `export default c => { ${bits}; c.assert(false, "x".repeat(5000)) }\n`)
      const run = yield* runCli(["check", file, "--json", "--all", "--max-counterexamples", "200"])
      assert.strictEqual(run.exitCode, 1, run.stderr)
      const result = yield* Schema.decodeEffect(Schema.fromJsonString(CheckResult))(run.stdout)
      assert.strictEqual(result.counterexamples.length, 128)
    }).pipe(Effect.scoped)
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

  it.effect("inherits the CLI budget above 1024 and reports the source of an async limit", () =>
    Effect.gen(function* asyncBudget() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = `${dir}/promises.ts`
      const source = `export default c => c.exploreAsync(async () => {
        async function task() { await null }
        await Promise.all([task(), task(), task(), task()])
      }, () => null, { microtaskOrder: "adversarial" })`
      yield* fs.writeFileString(file, source)
      const cut = yield* runCli([file, "--max-branches", "1025"])
      assert.strictEqual(cut.exitCode, 2, cut.stderr)
      assert.include(cut.stdout, "completed: 1025")
      assert.include(cut.stdout, "maxAsyncBranches=1025 (raise with --max-branches)")
      yield* fs.writeFileString(file, source.replace("{ microtaskOrder:", "{ maxBranches: 2, microtaskOrder:"))
      const override = yield* runCli([file, "--max-branches", "25000", "--json"])
      assert.strictEqual(override.exitCode, 2, override.stderr)
      const result = yield* Schema.decodeEffect(Schema.fromJsonString(CheckResult))(override.stdout)
      assert.strictEqual(result.metrics.completed, 2)
      assert.deepStrictEqual(result.bounds, [
        { name: "maxAsyncBranches", limit: 2, raiseWith: "exploreAsync(fn, verdict, { maxBranches })" },
      ])
    }).pipe(Effect.scoped)
  )

  it.effect("flags vacuity, honors the opt-out and preserves counterexample and truncation precedence", () =>
    Effect.gen(function* vacuity() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = `${dir}/prune.ts`
      yield* fs.writeFileString(file, 'export default c => { if(c.maybe("x")) c.assume(false); c.prune() }')
      const vacuous = yield* runCli([file])
      assert.strictEqual(vacuous.exitCode, 2, vacuous.stderr)
      assert.include(vacuous.stdout, "VACUOUS")
      assert.include(vacuous.stdout, "--allow-vacuous")
      assert.strictEqual((yield* runCli([file, "--allow-vacuous"])).exitCode, 0)
      const depth = yield* runCli([file, "--max-depth", "0"])
      assert.include(depth.stdout, "maxDepth=0 (raise with --max-depth)")
      const cut = yield* runCli([file, "--max-branches", "1"])
      assert.include(cut.stdout, "TRUNCATED")
      assert.include(cut.stdout, "maxBranches=1 (raise with --max-branches)")
      yield* fs.writeFileString(file, 'export default c => { if(!c.maybe("x")) c.prune(); c.assert(false, "boom") }')
      assert.strictEqual((yield* runCli([file])).exitCode, 1)
    }).pipe(Effect.scoped)
  )

  it.effect("reports FIFO coverage and preserves nondefault settings on replay", () =>
    Effect.gen(function* asyncReplay() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = `${dir}/race.ts`
      yield* fs.writeFileString(
        file,
        `export default c => c.exploreAsync(
        async () => await Promise.race([Promise.resolve(1), Promise.resolve(2)]),
        value => value === 1 ? null : "second")`
      )
      const fifo = yield* runCli([file, "--vm", "ts"])
      assert.strictEqual(fifo.exitCode, 0)
      assert.include(fifo.stdout, "FIFO ran 1 schedule")
      const args = [
        file,
        "--vm",
        "ts",
        "--seed",
        "42",
        "--now-ms=-123",
        "--timeout-ms",
        "15000",
        "--max-live-objects",
        "200000",
        "--microtask-order",
        "adversarial",
      ]
      const failure = yield* runCli(args)
      assert.strictEqual(failure.exitCode, 1, failure.stderr)
      assert.include(failure.stdout, "COUNTEREXAMPLE FOUND (2 decisions)")
      assert.include(failure.stdout, "[adversarial]")
      assert.include(failure.stdout, args.slice(1).join(" ") + " --replay 2,2,1,0")
      const replayed = yield* runCli([...args, "--replay", "2,2,1,0", "--json"])
      assert.strictEqual(replayed.exitCode, 1, replayed.stderr)
      assert.include(replayed.stdout, '"microtaskOrder": "adversarial"')
    }).pipe(Effect.scoped)
  )

  it.effect("auto falls back for missing runners and never hides a failing executable", () =>
    Effect.gen(function* automaticVm() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const env = { FORKCHECK_RUST_RUNNER: `${dir}/runner` }
      const args = ["scenario", "fencing-lock", "--variant", "fixed"]
      const fallback = yield* runCli([...args, "--vm", "auto", "--json"], env)
      assert.strictEqual(fallback.exitCode, 0)
      assert.include(fallback.stderr, "Using the TypeScript VM")
      assert.include(fallback.stdout, '"vm": "ts"')
      const limited = yield* runCli([...args, "--max-live-objects", "100", "--json"], env)
      assert.strictEqual(limited.exitCode, 3)
      assert.include(limited.stdout, '"vm": "ts"')
      assert.include(limited.stderr, "Using the TypeScript VM")
      yield* fs.writeFileString(env.FORKCHECK_RUST_RUNNER, "#!/nonexistent/interpreter\n")
      yield* fs.chmod(env.FORKCHECK_RUST_RUNNER, 0o755)
      const launchFailure = yield* runCli(args, env)
      assert.strictEqual(launchFailure.exitCode, 0)
      assert.include(launchFailure.stdout, "VM: ts")
      yield* fs.writeFileString(env.FORKCHECK_RUST_RUNNER, "#!/bin/sh\ncat >/dev/null\nexit 17\n")
      yield* fs.chmod(env.FORKCHECK_RUST_RUNNER, 0o755)
      const broken = yield* runCli(args, env)
      assert.strictEqual(broken.exitCode, 3)
      assert.include(broken.stderr, "exited 17")
      yield* fs.writeFileString(
        env.FORKCHECK_RUST_RUNNER,
        "#!/bin/sh\ncat >/dev/null\nprintf '{\"ok\":true,'\nkill -KILL $$\n"
      )
      const killed = yield* runCli(args, env)
      assert.strictEqual(killed.exitCode, 3)
      assert.strictEqual(killed.stdout, "")
      assert.include(killed.stderr, "SIGKILL")
      assert.notInclude(killed.stderr, "Using the TypeScript VM")
      yield* fs.writeFileString(
        env.FORKCHECK_RUST_RUNNER,
        "#!/bin/sh\ncat >/dev/null\necho 'started search' >&2\nkill -KILL $$\n"
      )
      const explained = yield* runCli(args, env)
      assert.strictEqual(explained.exitCode, 3)
      assert.include(explained.stderr, "started search")
      assert.notInclude(explained.stderr, "Using the TypeScript VM")
      assert.strictEqual((yield* runCli([...args, "--vm", "ts"], env)).exitCode, 0)
    }).pipe(Effect.scoped)
  )

  it.effect("refuses a long flag written with one dash and keeps every valid use of one dash", () =>
    Effect.gen(function* singleDash() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = `${dir}/bug.ts`
      yield* fs.writeFileString(file, 'export default c => c.assert(Date.now() === -5, "bug")')

      const typos: Effect.Effect<void, unknown, ChildProcessSpawner.ChildProcessSpawner | Path.Path>[] = []

      for (const [args, message] of [
        [[file, "-vm", "ts"], "Unrecognized flag: -vm. Did you mean --vm?"],
        [["-vm", "ts", file], "Did you mean --vm?"],
        [["check", file, "-max-branches", "500"], "Did you mean --max-branches?"],
        [[file, "-maxDepth=100"], "Did you mean --max-depth=100?"],
        [[file, "--max-branches", "-vm", "ts"], "Did you mean --vm?"],
        [["scenario", "fencing-lock", "-variant", "fixed"], "Did you mean --variant?"],
        [[file, "-hurry"], "Flags start with two dashes"],
      ] as const) {
        typos.push(
          Effect.map(runCli(args), (typo) => {
            assert.strictEqual(typo.exitCode, 3, args.join(" "))
            assert.strictEqual(typo.stdout, "")
            assert.include(typo.stderr, message)
          })
        )
      }

      const valid = [["-h"], ["-v"], ["-help"], ["-version"], [file, "--vm", "ts", "--now-ms", "-5"]].map((args) =>
        Effect.map(runCli(args), ({ exitCode }) => assert.strictEqual(exitCode, 0, args.join(" ")))
      )

      yield* Effect.all([...typos, ...valid], { concurrency: 4 })

      const dashed = yield* runCli(["check", "--vm", "ts", "--", "-bug.ts"])
      assert.strictEqual(dashed.exitCode, 3)
      assert.include(dashed.stderr, "ModelFileError")
    }).pipe(Effect.scoped)
  )

  it.effect("falls back or exits 3 when the runner can't start, and never exits 1 for a passing model", () =>
    Effect.gen(function* unstartableRunner() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const args = ["scenario", "fencing-lock", "--variant", "fixed"]

      const cases = [
        "",
        "\u0000\u0001 not a program",
        "#!/bin/sh\nkill -KILL $$\n",
        "#!/bin/sh\n/bin/cat >&2 <<'END'\nrunner: version `GLIBC_2.35' not found (required by runner)\nEND\nexit 1\n",
      ].map((contents, index) =>
        Effect.gen(function* unstartable() {
          const file = `${dir}/runner${index}`
          const env = { FORKCHECK_RUST_RUNNER: file }
          yield* fs.writeFileString(file, contents)
          yield* fs.chmod(file, 0o755)

          const [fallback, required, json] = yield* Effect.all(
            [
              runCli(args, env),
              runCli([...args, "--vm", "rust"], env),
              runCli([...args, "--vm", "rust", "--json"], env),
            ],
            { concurrency: "unbounded" }
          )

          assert.strictEqual(fallback.exitCode, 0, contents)
          assert.strictEqual(fallback.stderr, "Rust runner unavailable. Using the TypeScript VM.\n", contents)
          assert.include(fallback.stdout, "VM: ts")
          assert.strictEqual(required.exitCode, 3, contents)
          assert.strictEqual(required.stdout, "", contents)
          assert.include(required.stderr, file)
          assert.strictEqual(json.exitCode, 3, contents)
          assert.include(json.stdout, '"status": "ERROR"')
        })
      )

      yield* Effect.all(cases, { concurrency: 2 })
    }).pipe(Effect.scoped)
  )

  it.effect("reports a crash during a check as an error, never as a counterexample", () =>
    Effect.gen(function* crashes() {
      const breakSearch = `const write = JSON.stringify
        JSON.stringify = (value, ...rest) => {
          if (value?.strategy) throw new Error("boom")
          return write(value, ...rest)
        }`
      const env = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(breakSearch)}` }
      const args = ["scenario", "fencing-lock", "--vm", "ts"]
      const [text, json] = yield* Effect.all([runCli(args, env), runCli([...args, "--json"], env)], { concurrency: 2 })
      assert.strictEqual(text.exitCode, 3)
      assert.strictEqual(text.stdout, "")
      assert.include(text.stderr, "UnexpectedError: ForkCheck stopped unexpectedly: boom")
      assert.strictEqual(json.exitCode, 3)
      assert.include(json.stdout, '"status": "ERROR"')
    })
  )

  it.effect("exits 3 when ForkCheck itself can't load", () =>
    Effect.gen(function* brokenInstall() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.copy(yield* path.fromFileUrl(new URL("../dist", import.meta.url)), path.join(dir, "dist"))
      yield* fs.writeFileString(path.join(dir, "package.json"), '{ "type": "module" }')
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [path.join(dir, "dist/cli.js"), "list"]))
      const stderr = yield* Stream.mkString(Stream.decodeText(handle.stderr))
      assert.strictEqual(Number(yield* handle.exitCode), 3)
      assert.include(stderr, "ForkCheck stopped unexpectedly")
    }).pipe(Effect.scoped)
  )

  it.effect("names timeout and live-object budgets and gives flags to raise them", () =>
    Effect.gen(function* resourceFlags() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = `${dir}/loop.ts`
      yield* fs.writeFileString(file, "export default () => { while (true) {} }")
      const timed = yield* runCli([file, "--timeout-ms", "50"])
      assert.strictEqual(timed.exitCode, 3)
      assert.include(timed.stderr, "timeoutMs=50 (raise with --timeout-ms)")
      assert.include(timed.stderr, "For partial counts, set a --max-branches")
      for (const vm of process.env.FORKCHECK_REQUIRE_RUST === "1" ? ["ts", "rust"] : ["ts"]) {
        const limited = yield* runCli(["scenario", "fencing-lock", "--vm", vm, "--max-live-objects", "100"])
        assert.include(limited.stderr, `VM: ${vm}`)
        assert.include(limited.stderr, "ObjectLimitExceeded")
        assert.strictEqual(limited.exitCode, 3)
        assert.include(limited.stderr, "maxLiveObjects=100 (raise with --max-live-objects")
      }
    }).pipe(Effect.scoped)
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
      assert.include(example.stdout, `Replay: forkcheck check '${file}' --vm `)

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
      const files = [invalid, failure, pass, cut, ...bound, "--json"]
      const mixed = yield* runCli([...files, "--vm", "ts"])
      assert.strictEqual(mixed.exitCode, 3, mixed.stderr)
      assert.strictEqual(mixed.stderr, "")

      const fallback = yield* runCli(files, { FORKCHECK_RUST_RUNNER: path.join(dir, "missing-runner") })
      assert.strictEqual(fallback.exitCode, 3)
      assert.strictEqual(fallback.stderr, "Rust runner unavailable. Using the TypeScript VM.\n")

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
        ["namespace", "namespace A { export const k = 1 }", "1:1", "erasable TypeScript"],
        ["using", "export default function model() {\n  using lease = null\n}", "2:3", "} finally {"],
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
