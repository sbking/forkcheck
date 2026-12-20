import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Layer, Path, Result, Schema, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"

import { RustRunnerError } from "../src/domain/errors/rust-runner-error.ts"
import { VmBudgetExceededError } from "../src/runtime/vm-budget-exceeded-error.ts"
import { RustRunner } from "../src/services/rust-runner.ts"
import type { RustExecuteOptions } from "../src/services/rust-runner.ts"

const execute = (binary: string, options: Partial<RustExecuteOptions> = {}) =>
  RustRunner.use((runner) => runner.execute("return 42", { timeout: "1 second", ...options })).pipe(
    Effect.provide(
      RustRunner.layer.pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ FORKCHECK_RUST_RUNNER: binary })))
      ),
      { local: true }
    )
  )

const failureOf = Effect.fnUntraced(function* failureOf(binary: string, options?: Partial<RustExecuteOptions>) {
  const outcome = yield* Effect.result(execute(binary, options))

  if (Result.isSuccess(outcome)) {
    assert.fail("expected a runner failure")
  }

  return outcome.failure
})

const executable = Effect.fnUntraced(function* executable(script: string, interpreter = "/bin/sh") {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped()
  const file = path.join(dir, "runner")
  yield* fs.writeFileString(file, `#!${interpreter}\n/bin/cat >/dev/null\n${script}\n`)
  yield* fs.chmod(file, 0o700)

  return file
})

layer(NodeServices.layer)("Rust runner process boundary", (it) => {
  it.effect("accepts stdout at the UTF-8 byte limit and rejects the very next byte", () =>
    Effect.gen(function* stdoutBoundary() {
      const value = "🦀".repeat(16)
      const json = JSON.stringify({ ok: true, value })
      const size = new TextEncoder().encode(json).byteLength
      const file = yield* executable(`printf '%s' '${json}'`)
      const exact = yield* execute(file, { maxStdoutBytes: size })
      assert.strictEqual(exact, value)

      const error = yield* failureOf(file, { maxStdoutBytes: size - 1 })
      assert.instanceOf(error, VmBudgetExceededError)
      assert.strictEqual(error.budget, "output")
      assert.include(error.message, String(size - 1))
    }).pipe(Effect.scoped)
  )

  it.effect("interrupts an oversized stdout producer before EOF", () =>
    Effect.gen(function* overrun() {
      const fs = yield* FileSystem.FileSystem
      const file = yield* executable('/bin/dd if=/dev/zero bs=65536 count=128 && touch "$0.done"')
      const error = yield* failureOf(file, { maxStdoutBytes: 64 })
      assert.instanceOf(error, VmBudgetExceededError)
      assert.strictEqual(error.budget, "output")
      assert.isFalse(yield* fs.exists(`${file}.done`))
    }).pipe(Effect.scoped)
  )

  it.effect("drains stderr to exit and retains complete UTF-8 characters within the byte limit", () =>
    Effect.gen(function* stderrBoundary() {
      const prefix = "é".repeat(32)

      const file = yield* executable(
        `printf '%s' '${prefix}🦀hidden' >&2\n/bin/dd if=/dev/zero bs=65536 count=16 >&2\nexit 23`
      )

      const error = yield* failureOf(file, { maxStderrBytes: 65 })
      assert.instanceOf(error, RustRunnerError)
      assert.strictEqual(error.reason, "ExitedAbnormally")
      assert.strictEqual(error.message, `Rust runner exited 23: ${prefix}… [stderr truncated]`)
      assert.deepStrictEqual(error.cause, { exitCode: 23, stderr: `${prefix}… [stderr truncated]` })
    }).pipe(Effect.scoped)
  )

  it.effect("preserves stderr at the limit without a truncation marker", () =>
    Effect.gen(function* exactStderr() {
      const file = yield* executable("printf 'broken' >&2\nexit 9")
      const error = yield* failureOf(file, { maxStderrBytes: 6 })
      assert.instanceOf(error, RustRunnerError)
      assert.strictEqual(error.message, "Rust runner exited 9: broken")
    }).pipe(Effect.scoped)
  )

  it.effect("keeps the platform cause and build instructions for a missing binary", () =>
    Effect.gen(function* missingBinary() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()
      const error = yield* failureOf(path.join(dir, "absent"))
      assert.instanceOf(error, RustRunnerError)
      assert.strictEqual(error.reason, "MissingBinary")
      assert.include(error.message, "pnpm run build:rust")
      assert.include(error.message, "cargo build --release --locked --manifest-path rust-runner/Cargo.toml")
      assert.nestedPropertyVal(error, "cause.reason._tag", "NotFound")
      assert.nestedPropertyVal(error, "cause.cause.code", "ENOENT")
      const codec = Schema.toCodecJson(RustRunnerError)
      const encoded = yield* Schema.encodeEffect(codec)(error)
      const decoded = yield* Schema.decodeEffect(codec)(encoded)
      assert.instanceOf(decoded.cause, Error)
      assert.include(decoded.cause.message, "NotFound")
    }).pipe(Effect.scoped)
  )

  it.effect("distinguishes a directory from a missing binary", () =>
    Effect.gen(function* directory() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const error = yield* failureOf(dir)
      assert.instanceOf(error, RustRunnerError)
      assert.strictEqual(error.reason, "UnreadableBinary")
      assert.nestedPropertyVal(error, "cause.type", "Directory")
    }).pipe(Effect.scoped)
  )

  it.effect("retains non-ENOENT stat failures", () =>
    Effect.gen(function* invalidParent() {
      const path = yield* Path.Path
      const file = yield* executable("exit 0")
      const error = yield* failureOf(path.join(file, "runner"))
      assert.instanceOf(error, RustRunnerError)
      assert.strictEqual(error.reason, "UnreadableBinary")
      assert.nestedPropertyVal(error, "cause.reason.method", "stat")
      assert.nestedPropertyVal(error, "cause.cause.code", "ENOTDIR")
    }).pipe(Effect.scoped)
  )

  it.effect("retains the OS failure when a runner cannot be read or executed", () =>
    Effect.gen(function* permissionDenied() {
      const fs = yield* FileSystem.FileSystem
      const file = yield* executable("exit 0")

      for (const mode of [0o600, 0o100]) {
        yield* fs.chmod(file, mode)
        const error = yield* failureOf(file)
        assert.instanceOf(error, RustRunnerError)
        assert.strictEqual(error.reason, "UnreadableBinary")
        assert.nestedPropertyVal(error, "cause.reason._tag", "PermissionDenied")
        assert.nestedPropertyVal(error, "cause.cause.code", "EACCES")
      }
    }).pipe(Effect.scoped)
  )

  it.effect("retains spawn failures after a successful stat and access", () =>
    Effect.gen(function* invalidInterpreter() {
      const file = yield* executable("exit 0", "/nonexistent/forkcheck-interpreter")
      const error = yield* failureOf(file)
      assert.instanceOf(error, RustRunnerError)
      assert.strictEqual(error.reason, "SpawnFailed")
      assert.nestedPropertyVal(error, "cause.reason.method", "spawn")
      assert.nestedPropertyVal(error, "cause.cause.code", "ENOENT")
    }).pipe(Effect.scoped)
  )

  it.effect("distinguishes a failed stream after launch from a failed spawn", () =>
    Effect.gen(function* transportFailure() {
      const fs = yield* FileSystem.FileSystem
      const file = yield* executable("exit 0")
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const cause = yield* Effect.flip(fs.readFile(file + ".missing"))
      const broken = ChildProcessSpawner.make((command) =>
        Effect.map(spawner.spawn(command), (handle) => ({ ...handle, stdout: Stream.fail(cause) }))
      )
      const error = yield* failureOf(file).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, broken))
      assert.instanceOf(error, RustRunnerError)
      assert.strictEqual(error.reason, "TransportFailed")
      assert.strictEqual(error.cause, cause)
    }).pipe(Effect.scoped)
  )

  it.effect("keeps the schema failure when stdout is malformed", () =>
    Effect.gen(function* malformedOutput() {
      const file = yield* executable("printf 'not json'")
      const error = yield* failureOf(file)
      assert.instanceOf(error, RustRunnerError)
      assert.strictEqual(error.reason, "MalformedOutput")
      assert.isTrue(Schema.isSchemaError(error.cause))
    }).pipe(Effect.scoped)
  )
})
