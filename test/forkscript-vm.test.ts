import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Predicate } from "effect"

import { ForkScriptVm, settleForkScriptResult } from "../src/runtime/forkscript-vm.ts"
import { settleVmResult } from "../src/runtime/vm-result.ts"
import { failureOf } from "./failure-of.ts"

describe("ForkScriptVm", () => {
  it.effect("runs a program and returns its JSON value", () =>
    Effect.gen(function* runsAProgram() {
      const vm = yield* ForkScriptVm
      const value = yield* vm.execute("const xs = [1, 2, 3]; return { sum: xs.reduce((a, b) => a + b, 0) }")

      assert.deepStrictEqual(value, { sum: 6 })
    }).pipe(Effect.provide(ForkScriptVm.layer))
  )

  it.effect("runs multi-shot delimited continuations", () =>
    Effect.gen(function* runsContinuations() {
      const vm = yield* ForkScriptVm

      const value = yield* vm.execute(`
        const flip = Fx.op('flip')
        const seen = Fx.shared([])
        Fx.handle(() => {
          const a = Fx.perform(flip)
          const b = Fx.perform(flip)
          seen.value.push(String(a) + String(b))
        }, { [flip](_, k) { k.resume(false); k.resume(true) } })
        return seen.value
      `)

      assert.deepStrictEqual(value, ["falsefalse", "falsetrue", "truefalse", "truetrue"])
    }).pipe(Effect.provide(ForkScriptVm.layer))
  )

  it.effect("turns a thrown error into a VmExecutionError with its location", () =>
    Effect.gen(function* turnsThrownErrors() {
      const vm = yield* ForkScriptVm
      const error = yield* failureOf(vm.execute("const x = 1\nthrow new Error('boom')"))

      assert.strictEqual(error._tag, "VmExecutionError")
      assert.include(error.message, "boom")
    }).pipe(Effect.provide(ForkScriptVm.layer))
  )

  it.effect("reports a malformed VM diagnostic as a typed execution failure", () =>
    Effect.gen(function* malformedOutput() {
      const error = yield* failureOf(
        settleForkScriptResult({
          ok: false,
          error: { kind: "TypeError", message: "boom", location: { line: 1.5, column: 1 } },
        })
      )

      assert.deepInclude(error, { _tag: "VmExecutionError", kind: "MalformedOutput" })
      assert.include(error.message, "line")
    })
  )

  it.effect("turns the time budget into a VmBudgetExceededError", () =>
    Effect.gen(function* turnsTimeBudget() {
      const vm = yield* ForkScriptVm
      const error = yield* failureOf(vm.execute("while (true) {}", { timeout: "50 millis" }))

      assert.strictEqual(error._tag, "VmBudgetExceededError")
      assert.strictEqual(Predicate.isTagged(error, "VmBudgetExceededError") ? error.budget : undefined, "time")
    }).pipe(Effect.provide(ForkScriptVm.layer))
  )

  it.effect("runs under a time budget longer than a Node timer can hold", () =>
    Effect.gen(function* longBudget() {
      const vm = yield* ForkScriptVm
      const program = "let n = 0; while (n < 300000) n++; return n"
      assert.strictEqual(yield* vm.execute(program, { timeout: 3_000_000_000 }), 300_000)
    }).pipe(Effect.provide(ForkScriptVm.layer))
  )

  it.effect("turns a truncated result into a VmBudgetExceededError", () =>
    Effect.gen(function* turnsTruncatedResults() {
      const vm = yield* ForkScriptVm
      const error = yield* failureOf(vm.execute("return 'x'.repeat(4096)", { maxOutputBytes: 64 }))

      assert.strictEqual(error._tag, "VmBudgetExceededError")
      assert.strictEqual(Predicate.isTagged(error, "VmBudgetExceededError") ? error.budget : undefined, "output")
    }).pipe(Effect.provide(ForkScriptVm.layer))
  )

  it.live("interrupting execute stops the guest run", () =>
    Effect.gen(function* interruptsExecute() {
      const vm = yield* ForkScriptVm
      const fiber = yield* Effect.forkChild(vm.execute("while (true) {}"))

      yield* Effect.yieldNow

      const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))

      assert.isTrue(Exit.hasInterrupts(exit))
    }).pipe(Effect.provide(ForkScriptVm.layer))
  )

  it.effect("settles results the Rust runner reports in the same shape", () =>
    Effect.gen(function* settlesRunnerResults() {
      assert.strictEqual(yield* settleVmResult({ ok: true, value: 7 }), 7)

      const timeout = yield* failureOf(settleVmResult({ ok: false, error: { kind: "TimeoutExceeded", message: "t" } }))

      assert.strictEqual(timeout._tag, "VmBudgetExceededError")

      const failure = yield* failureOf(
        settleVmResult({ ok: false, error: { kind: "TypeError", message: "x", location: { line: 3, column: 1 } } })
      )

      assert.deepStrictEqual(Predicate.isTagged(failure, "VmExecutionError") ? failure.location : undefined, {
        line: 3,
        column: 1,
      })
    })
  )
})
