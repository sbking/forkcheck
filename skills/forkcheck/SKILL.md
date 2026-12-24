---
name: forkcheck
description: Model and replay concurrent JavaScript or TypeScript failures with ForkCheck. Use for actor interleavings, async/await races, retries, leases, duplicate deliveries, outboxes, sagas, and fault injection.
---

# ForkCheck

Use a small executable model to ask which ordering or fault breaks a specific safety property. Keep each actor's ordinary control flow, call stack, and local variables. Choose `spawn` for explicit scheduling boundaries and `exploreAsync` for Promise microtasks.

## Workflow

1. Read the target code and tests. Identify shared state, the operations that must be atomic, where actors can interleave, which calls can fail before or after committing, and the invariant a user depends on. Record assumptions about retries, delivery, ordering, and durability.
2. Write `[name].forkcheck.ts` with a synchronous default export accepting `check: CheckAPI`. Import types with `import type { CheckAPI } from "forkcheck"`. Import pure helpers from relative TS/JS files when possible. Replace the network, clock, storage, and other I/O with explicit in-memory state. Make relevant faults decisions with `maybe` or `choose`. Bound loops, requests, and actors.
3. Run `npx forkcheck [name].forkcheck.ts`. Use `npx forkcheck list` and `npx forkcheck show fencing-lock --variant fixed` for examples. Use `--json` for machine-readable traces and metrics.
4. Confirm that the buggy version fails for the intended reason. Copy the printed `Replay: forkcheck ... --replay ...` command, prefixing it with `npx` if the binary is only available through npm. Preserve the exact model, decision list, VM, order, clock, seed and limits. Date and Math.random start at fixed defaults of zero. For async cases use `counterexamples[0].decisions`, which includes the microtask schedule. `branchPath` alone cannot replay it.
5. Fix the implementation and update the model to match the fix. Rerun the full search without `--replay`. For terminating models, require `PASS` with meaningful completed branches. For a finite cycle, check the reachable states and duplicate visits below. Never weaken the assertion, hide an ordering with `assume`, or drop a fault to make the check pass. Keep the failing example as a regression test when practical. Report the invariant, failing schedule, assumptions, bounds, and final verdict.

Exit codes are `0` for `PASS`, `1` for a counterexample, `2` for `TRUNCATED` or `VACUOUS`, and `3` for an error, including runaway recursion that exhausts the call stack. If every branch hits `check.assume(false)` or `check.prune()`, investigate the assumptions. Use `--allow-vacuous` only when zero completions are intentional.

Choose `--strategy hybrid|dfs|bfs`. The default `hybrid` searches shallow layers first, then switches to depth first to bound memory. Use `bfs` for a shortest path or `dfs` for a narrow frontier. `--vm auto` prefers Rust and falls back to TypeScript if the runner is missing or can't start. Write long flags with two dashes. One dash, as in `-vm`, is an error. `--max-branches` also sets each `exploreAsync` budget unless you pass a per-call override. A truncated search is inconclusive. Read the reported limit before raising it.

## CheckAPI

- `check.spawn(name, body, { daemon: true })` creates a synchronous actor. Use ordinary functions for the model and its actors. Generator functions are rejected. Omit the options for ordinary actors. Only use a daemon for a consumer that can legitimately remain blocked.
- `check.yield(event?, detail?)` suspends the current actor. A plain object captures locals. `check.waitUntil(predicate)` pauses only while the predicate is false. If it already holds, the actor continues immediately. Use `yield()` to give another actor a turn. `check.join()` runs actors before a final assertion. An ordinary actor still blocked at quiescence fails with a deadlock.
- `check.choose(label, options)` forks over a nonempty list. `check.maybe(label)` tries false and true. `check.assume(condition)` discards impossible branches.
- `check.stateKey(() => [phase, count])` merges equivalent states at choices, steps, actor turns, and completion. Include every value that can affect future behavior, especially hidden locals and loop positions. An incomplete key can hide bugs. If only some branches replace a check method, record which version is installed. Check a known failing case first. Register the reader once. Keep consumed operands in the projection until the expression finishes. Use acyclic data without getters. Property order and shared references matter. ForkCheck encodes the ordered options together with the projection and skips the visit if an option cannot be encoded. Include any other relevant identity comparisons in the key. Check `metrics.unknownSiteSkips` for calls whose source positions were unavailable and `metrics.unsafeStateSkips` for skipped visits such as those in cleanup. Replay skips pruning by key.
- `check.dedup(key)` uses only your key. Include the actor, its position and every other detail needed to distinguish different futures.
- `check.watch(() => ({ ... }))` snapshots shared state at steps and failures. `check.step(event)` records an event without yielding. `check.locals({ ... })` and a plain object at `yield` capture snapshots. Include live objects in your key when another actor can change them or their identity relative to other projected values matters.
- `check.assert(condition, message)` fails the current branch. `check.exploreAsync(asyncWork, verdict, { maxBranches, microtaskOrder })` explores Promise schedules. The verdict receives the returned value and schedule and returns `null` for success or a failure message.

## Two workers and a lost acknowledgment

Both workers check the same delivery ID. Either can pause after reading. A lost acknowledgment can also trigger a retry after the effect committed.

```ts
import type { CheckAPI } from "forkcheck"

export default function model(check: CheckAPI) {
  let delivered = false
  let charges = 0
  check.watch(() => ({ delivered, charges }))
  for (const worker of ["A", "B"]) {
    check.spawn(worker, () => {
      if (delivered) return
      check.yield("read delivery marker", { delivered })
      charges++
      check.step("charged")
      if (check.maybe("ack lost")) charges++
      delivered = true
    })
  }
  check.join()
  check.assert(charges === 1, "One delivery must charge exactly once")
}
```

Model the fix by having the recipient atomically deduplicate a stable ID on every attempt, including retries. Keep the pause and the lost acknowledgment.

## Competing replies and retries

Keep mutable state inside async work. Only `check.io` may be called there. Make choices before the call, then return data to the verdict. An omitted verdict return is an error.

```ts
import type { CheckAPI } from "forkcheck"

export default function model(check: CheckAPI) {
  check.exploreAsync(async () => {
    let balance = 0
    async function deposit(id: string) {
      const before = await check.io("read " + id, () => balance)
      await check.io("write " + id, () => { balance = before + 10 })
    }
    await Promise.all([deposit("A"), deposit("B")])
    return balance
  }, balance => balance === 20 ? null : "Lost deposit")
}
```

Look for `warnings` even when a check passes. An unhandled background rejection can leave the verdict unchanged. Repeated warnings at the same location include a `count`. Await work whose failure matters. Uncaught exceptions after a choice or schedule decision include replay decisions.

The callback runs at arrival. A throw rejects the Promise. If a catch block starts another `check.io`, the retry becomes eligible on that path. Test an atomic increment at the write and confirm the store supports it.

FIFO drains ready microtasks before choosing the next pending arrival. Already settled promises alone give one schedule. Read the arrival labels in the trace. Use `--microtask-order adversarial` for the older stress search, which can reorder ready jobs in ways JavaScript cannot. A per-call `microtaskOrder` overrides the flag. Confirm failures with realistic FIFO arrivals.

## Check a finite cycle

```ts
import type { CheckAPI } from "forkcheck"

export default function model(check: CheckAPI) {
  let phase = 0
  check.stateKey(() => phase)
  while (true) {
    if (check.maybe("advance")) phase = (phase + 1) % 3
    check.assert(phase >= 0 && phase < 3, "invalid phase")
  }
}
```

This graph has three reachable states and no terminal state. A `PASS` with `completed: 0` is expected when revisits close every path. Check `statesVisited`, `dedupPruned` and `assumptionsPruned` together. An assumption that discards all paths gives `VACUOUS`. When a loop reaches `maxDepth`, look for missing or unbounded state before raising the limit.

## Scope

The deterministic, confined VM runs pure JS and erasable TypeScript. File checks support static relative `.ts` and `.js` imports and directory indexes, including `.` and `..`. Source strings and browser workers have no file resolver. Ordinary enums and simple private instance fields are supported. Use plain objects for namespaces and `finally` blocks instead of `using`, which is refused. There is no host I/O or external npm runtime loading. Promise exploration covers the modeled microtasks. Represent timers, network arrivals, and process failures explicitly.

Call the API through the default export's parameter, its destructured methods, or a local alias. Calls in helpers outside the default export, or through a property such as `ctx.check`, have no line number, and `stateKey` never merges states there.

Inside the default export, use a function declaration or a `const` function for a shared helper. Use it only in direct calls or as an actor body. Project any arguments and caller positions that affect what happens next. ForkCheck skips automatic reduction in `finally`, in expressions with unaccounted operands and in generator and async helpers and in helpers with any such caller or an unknown caller, including callbacks passed to `forEach` and actors returned by a factory. These rules also cover suspended actors and joins. Recursion and circular imports back to the model can disable automatic reduction throughout the model. Move choices with pending arguments, array elements or template substitutions to their own statements. Calls like `s.ok = check.maybe("ok")` or `s.ok = flaky()` can reduce with a `const` receiver and a safe local helper. Module-level, destructured and `for...of` constants count. Keep the loop position in the key when it matters. With literal labels and options, a choice can follow a variable argument or an own data field, or supply the value in `slots[i] = check.choose("n", [0, 1])`. Include the earlier value or index in the key.

The VM differs from JavaScript in ways that can change a verdict:

- Sorting numbers without a comparator is numeric, where JavaScript compares text. Always pass a comparator, and check whether the real code has one.
- A comparator that returns a boolean sorts, where JavaScript usually leaves the order alone. Return a number.
- A `then` getter is read in a later Promise job, not when the object is handed over. Use an ordinary `then` method.
- `Promise.race([])` rejects, where JavaScript waits forever. Don't race an empty list.
- Two actors that pause inside `for...of` over one shared built-in iterator, such as `list.values()`, can both get the same item. Share an array and an index, or call `next()`.
- `{ __proto__: base }` adds an ordinary property, where JavaScript sets the prototype. Use `Object.create(base)`.
- A standard property the VM lacks, such as `Symbol.hasInstance`, reads as `undefined`.

The VM also lacks some built-ins. A missing global, a direct call such as `Symbol("lease")` and a misspelled name give exit code 3. A missing method on a value, such as `buffer.transfer()`, or a missing function called through another name appears as a counterexample instead. If a counterexample is an exception from a standard function, check that it also happens in JavaScript.

Objects cannot contain circular references, including two objects pointing to each other. Use IDs for back references.

Search is bounded. A pass applies to the modeled actors, choices, scheduling points, and assumptions. It cannot prove unbounded liveness, fairness, or correctness of omitted production behavior.
