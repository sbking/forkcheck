import { createRequire } from "node:module"

import {
  Config,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
  Stream,
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

import { RustRunnerError } from "../domain/errors/rust-runner-error.ts"
import type { VmError } from "../runtime/errors.ts"
import type { VmSettings } from "../runtime/forkscript-vm.ts"
import { VmBudgetExceededError } from "../runtime/vm-budget-exceeded-error.ts"
import { settleVmResult, VmResult } from "../runtime/vm-result.ts"

export interface RustExecuteOptions extends VmSettings {
  readonly timeout: Duration.Input
  readonly maxStdoutBytes?: number
  readonly maxStderrBytes?: number
}

const decodeRunnerOutput = Schema.decodeEffect(Schema.fromJsonString(VmResult))

const HANG_GRACE = Duration.seconds(5)

const MAX_STDOUT_BYTES = 64 * 1024 * 1024

const MAX_STDERR_BYTES = 256 * 1024

const binaryName = "forkcheck-rust-runner"

const packagedRunner = (executable: string): string[] => {
  const name = `@forkcheck/runner-${process.platform}-${process.arch}`
  try {
    return [createRequire(import.meta.url).resolve(`${name}/bin/${executable}`)]
  } catch {
    return []
  }
}

const resolveBinary = Effect.gen(function* resolveBinary() {
  const path = yield* Path.Path
  const explicit = yield* Config.option(Config.String("FORKCHECK_RUST_RUNNER"))

  if (Option.isSome(explicit)) {
    return path.resolve(explicit.value)
  }

  const fs = yield* FileSystem.FileSystem
  const paths = yield* Config.option(Config.String("PATH"))

  const file = yield* path.fromFileUrl(new URL(import.meta.url)).pipe(
    Effect.mapError(
      (cause) =>
        new RustRunnerError({
          reason: "UnreadableBinary",
          message: `Can't locate the Rust runner: ${cause.message}`,
          cause,
        })
    )
  )

  const executable = path.sep === "\\" ? `${binaryName}.exe` : binaryName
  // Both src/services/ and the bundled dist/chunks/ sit two directories below the package root.
  const root = path.resolve(path.dirname(file), "../..")
  const local = path.join(root, "rust-runner/target/release", executable)
  const bundled = path.join(root, "bin", executable)

  const directories = Option.getOrElse(paths, () => "").split(path.sep === "\\" ? ";" : ":")
  const searchPath = directories.flatMap((dir) => (dir === "" ? [] : [path.resolve(dir, executable)]))

  for (const binary of [...packagedRunner(executable), bundled, local, ...searchPath]) {
    const info = yield* fs.stat(binary).pipe(Effect.option)

    if (
      Option.isSome(info) &&
      info.value.type === "File" &&
      (path.sep === "\\" || /[1357]/u.test(info.value.mode.toString(8).slice(-3)))
    ) {
      return binary
    }
  }

  return local
})

const unreadableBinary = (binary: string, cause: Error) =>
  new RustRunnerError({ reason: "UnreadableBinary", message: `Can't run ${binary}: ${cause.message}`, cause })

const HEADER_BYTES = 20

// ELF e_machine values for the processors that have a packaged runner.
const elfMachines: Partial<Record<string, number>> = { x64: 62, arm64: 183 }

// Linux runs an executable it doesn't recognize as a shell script, so a damaged runner would appear to start.
const isLinuxProgram = (header: Uint8Array, arch: string) => {
  const [first, second, third, fourth] = header

  if (first === 0x23 && second === 0x21) {
    return true
  }

  if (header.length < HEADER_BYTES || first !== 0x7f || second !== 0x45 || third !== 0x4c || fourth !== 0x46) {
    return false
  }

  const machine = elfMachines[arch]
  const littleEndian = header[5] === 1

  return machine === undefined || new DataView(header.buffer, header.byteOffset).getUint16(18, littleEndian) === machine
}

const checkBinary = Effect.fn("RustRunner.checkBinary")(function* checkBinary(
  fs: FileSystem.FileSystem,
  binary: string
) {
  const info = yield* fs.stat(binary).pipe(
    Effect.mapError((cause) =>
      Match.value(cause.reason).pipe(
        Match.tag(
          "NotFound",
          () =>
            new RustRunnerError({
              reason: "MissingBinary",
              message:
                `Rust runner not found at ${binary}. Use --vm ts for the bundled VM. ` +
                "For --vm rust, run `pnpm run build:rust` or " +
                "`cargo build --release --locked --manifest-path rust-runner/Cargo.toml` in the ForkCheck repository, " +
                "then put forkcheck-rust-runner on PATH or set FORKCHECK_RUST_RUNNER to its executable path.",
              cause,
            })
        ),
        Match.orElse(() => unreadableBinary(binary, cause))
      )
    )
  )

  if (info.type !== "File") {
    return yield* new RustRunnerError({
      reason: "UnreadableBinary",
      message: `Can't run ${binary}: expected a file, found ${info.type}`,
      cause: { type: info.type, mode: info.mode },
    })
  }

  yield* fs.access(binary, { readable: true }).pipe(Effect.mapError((cause) => unreadableBinary(binary, cause)))

  if (process.platform === "linux") {
    const header = yield* fs.open(binary).pipe(
      Effect.flatMap((file) => file.readAlloc(HEADER_BYTES)),
      Effect.scoped,
      Effect.mapError((cause) => unreadableBinary(binary, cause))
    )

    if (
      !isLinuxProgram(
        Option.getOrElse(header, () => new Uint8Array()),
        process.arch
      )
    ) {
      return yield* new RustRunnerError({
        reason: "SpawnFailed",
        message: `Can't start ${binary}: it isn't a program for this system (${process.platform} ${process.arch})`,
        cause: { header },
      })
    }
  }
})

// What the Linux program loader prints, on glibc and musl, when it can't start a program.
const loaderFailure =
  /version [`'][^\n]+' not found|error while loading shared libraries:|Error loading shared library|Error relocating /u

// STATUS_INVALID_IMAGE_FORMAT, STATUS_DLL_NOT_FOUND, STATUS_ORDINAL_NOT_FOUND and STATUS_ENTRYPOINT_NOT_FOUND. The
// Windows loader reports a failure through the exit code alone.
const windowsLoaderCodes: ReadonlySet<number> = new Set([0xc000007b, 0xc0000135, 0xc0000138, 0xc0000139])

const readOutput = Effect.fnUntraced(function* readOutput<E>(
  stream: Stream.Stream<Uint8Array, E>,
  channel: "stdout" | "stderr",
  limit: number
) {
  const decoder = new TextDecoder()
  let remaining = Number.isSafeInteger(limit) && limit > 0 ? limit : 0
  let text = ""
  let truncated = false

  yield* Stream.runForEach(stream, (bytes) => {
    if (truncated) {
      return Effect.void
    }

    if (bytes.byteLength > remaining) {
      if (channel === "stdout") {
        return Effect.fail(
          new VmBudgetExceededError({ budget: "output", message: `Rust runner stdout exceeded ${limit} bytes` })
        )
      }

      truncated = true
    }

    const kept = bytes.subarray(0, remaining)
    remaining -= kept.byteLength
    text += decoder.decode(kept, { stream: true })

    return Effect.void
  })

  return truncated ? `${text}… [stderr truncated]` : text + decoder.decode()
})

export class RustRunner extends Context.Service<
  RustRunner,
  {
    readonly binary: string
    readonly execute: (
      program: string,
      options: RustExecuteOptions
    ) => Effect.Effect<unknown, VmError | RustRunnerError>
  }
>()("forkcheck/RustRunner") {
  static readonly layer: Layer.Layer<
    RustRunner,
    Config.ConfigError | RustRunnerError,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > = Layer.effect(
    RustRunner,
    Effect.gen(function* layer() {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const binary = yield* resolveBinary

      const run = Effect.fnUntraced(function* run(payload: string, options: RustExecuteOptions) {
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(binary, [], {
              stdin: { stream: Stream.encodeText(Stream.make(payload)) },
              forceKillAfter: "1 second",
            })
          )
          .pipe(
            // Node throws some launch failures, such as a file that isn't a program, instead of emitting them.
            Effect.catchDefect((cause) =>
              Effect.fail(
                new RustRunnerError({
                  reason: "SpawnFailed",
                  message: `Can't start ${binary}: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
                  cause,
                })
              )
            ),
            Effect.mapError((cause) =>
              cause instanceof RustRunnerError
                ? cause
                : Match.value(cause.reason).pipe(
                    Match.tag("PermissionDenied", () => unreadableBinary(binary, cause)),
                    Match.orElse(() => new RustRunnerError({ reason: "SpawnFailed", message: cause.message, cause }))
                  )
            )
          )

        return yield* Effect.all(
          {
            stdout: readOutput(handle.stdout, "stdout", options.maxStdoutBytes ?? MAX_STDOUT_BYTES),
            stderr: readOutput(handle.stderr, "stderr", options.maxStderrBytes ?? MAX_STDERR_BYTES),
            // A signal leaves no exit code, but stderr can still explain it.
            exit: Effect.result(handle.exitCode),
          },
          { concurrency: "unbounded" }
        )
      }, Effect.scoped)

      // macOS kills a damaged or incompatible program as it launches, which looks the same as a kill in mid-search.
      const canRun = run(JSON.stringify({ source: "return 1", options: { timeoutMs: 1000 } }), {
        timeout: HANG_GRACE,
      }).pipe(
        Effect.timeout(HANG_GRACE),
        Effect.map(({ exit }) => Result.isSuccess(exit)),
        Effect.orElseSucceed(() => false)
      )

      const execute = Effect.fn("RustRunner.execute")(function* execute(program: string, options: RustExecuteOptions) {
        yield* checkBinary(fs, binary)

        const timeout = Duration.fromInputUnsafe(options.timeout)
        const payload = JSON.stringify({
          source: program,
          options: {
            timeoutMs: Duration.toMillis(timeout),
            maxLiveObjects: options.maxLiveObjects,
            seed: options.seed,
            nowMs: options.nowMs,
          },
        })

        const output = yield* run(payload, options).pipe(
          Effect.catchTag("PlatformError", (cause) =>
            Effect.fail(new RustRunnerError({ reason: "TransportFailed", message: cause.message, cause }))
          ),
          Effect.timeoutOrElse({
            duration: Duration.sum(timeout, HANG_GRACE),
            orElse: () =>
              Effect.fail(new VmBudgetExceededError({ budget: "time", message: "The Rust runner stopped responding" })),
          })
        )

        const { exit, stderr, stdout } = output
        const exitCode = Result.isSuccess(exit) ? exit.success : undefined

        if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
          if (stdout === "" && (loaderFailure.test(stderr) || windowsLoaderCodes.has(Number(exitCode)))) {
            return yield* new RustRunnerError({
              reason: "SpawnFailed",
              message: `This system can't load ${binary}: ${stderr.trim() || `exit code ${exitCode}`}`,
              cause: { exitCode, stderr },
            })
          }

          if (Result.isFailure(exit)) {
            const { cause } = exit.failure
            const message = [Predicate.isError(cause) ? cause.message : exit.failure.message, stderr.trim()]
              .filter((text) => text !== "")
              .join(" ")

            // Any output shows that the runner started, so its failure belongs to this search.
            return yield* stdout !== "" || stderr.trim() !== "" || (yield* canRun)
              ? new RustRunnerError({ reason: "TransportFailed", message: `Rust runner stopped. ${message}`, cause })
              : new RustRunnerError({ reason: "SpawnFailed", message: `Can't run ${binary}. ${message}`, cause })
          }

          return yield* new RustRunnerError({
            reason: "ExitedAbnormally",
            message: `Rust runner exited ${exitCode}: ${stderr.trim()}`,
            cause: { exitCode, stderr },
          })
        }

        const result = yield* decodeRunnerOutput(stdout).pipe(
          Effect.mapError((cause) => new RustRunnerError({ reason: "MalformedOutput", message: cause.message, cause }))
        )

        return yield* settleVmResult(result)
      })

      return RustRunner.of({ binary, execute })
    })
  )

  static readonly layerUnavailable: Layer.Layer<RustRunner> = Layer.succeed(
    RustRunner,
    RustRunner.of({
      binary: binaryName,
      execute: () => Effect.fail(RustRunnerError.unavailable()),
    })
  )
}
