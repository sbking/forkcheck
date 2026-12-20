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
4. Confirm that the buggy version fails for the intended reason. Copy the printed `Replay: forkcheck ... --replay ...` command, prefixing it with `npx` if the binary is only available through npm. Preserve the exact model, decision list and any `--seed` and `--now-ms` options. Date and Math.random start at fixed defaults of zero. For async cases use `counterexamples[0].decisions`, which includes the microtask schedule. `branchPath` alone cannot replay it.
5. Fix the implementation and update the model to match the fix. Rerun the full search without `--replay`. Require `PASS` with meaningful completed branches. Never weaken the assertion, hide an ordering with `assume`, or drop a fault to make the check pass. Keep the failing example as a regression test when practical. Report the invariant, failing schedule, assumptions, bounds, and final verdict.

Exit codes are `0` for `PASS`, `1` for a counterexample, `2` for `TRUNCATED` or `VACUOUS`, and `3` for an error. If every branch hits `check.assume(false)` or `check.prune()`, investigate the assumptions. Use `--allow-vacuous` only when zero completions are intentional.

Choose `--strategy iddfs|dfs|bfs`. The default `iddfs` searches shallow layers first, then switches to depth first to bound memory. Use `bfs` for a shortest path or `dfs` for a narrow frontier. `--vm auto` prefers Rust and falls back to TypeScript. `--max-branches` also sets each `exploreAsync` budget unless you pass a per-call override. A truncated search is inconclusive. Read the reported limit before raising it.

## CheckAPI

- `check.spawn(name, body, { daemon: true })` creates a synchronous actor. Omit the options for ordinary actors. Only use a daemon for a consumer that can legitimately remain blocked.
- `check.yield(event?, detail?)` suspends the current actor. A plain object captures locals. `check.waitUntil(predicate)` blocks an actor until the predicate holds. `check.join()` runs actors before a final assertion. An ordinary actor still blocked at quiescence fails with a deadlock.
- `check.choose(label, options)` forks over a nonempty list. `check.maybe(label)` tries false and true. `check.assume(condition)` discards impossible branches.
- `check.stateKey(() => [phase, count])` merges equivalent states at choices, steps, actor turns, and completion. Include every value that can affect future behavior, especially hidden locals and loop positions. An incomplete key can hide bugs. Check a known failing case first. Use `check.dedup(key)` or `check.visited(key)` for manual checkpoints. Replay skips pruning by key.
- `check.watch(() => ({ ... }))` snapshots shared state at steps and failures. `check.step(event)` records an event without yielding. `check.locals({ ... })` records actor-local values.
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

## Promise order

The default `microtaskOrder: "fifo"` runs jobs in enqueue order. The schedule is `[]` even when multiple awaits resume. Inspect `jobLocations` for the corresponding source lines. To model network order, choose the first reply with `check.choose` outside the callback. Inside, make one deferred Promise per reply, start the requests, then resolve the promises in that order. Await a completed operation before opening the next gate if the protocol requires it. Run `forkcheck show bank-transfer` for an example.

Use `microtaskOrder: "adversarial"` only to stress arbitrary ready-job orders. Confirm any finding against legal external arrivals. Both VMs accept `--max-live-objects`. The TypeScript VM has an independent pending-Promise limit.

## A real async read-modify-write race

Keep the exported model synchronous. Allocate mutable state inside the async callback so schedules start from the same state.

```ts
import type { CheckAPI } from "forkcheck"

export default function model(check: CheckAPI) {
  check.exploreAsync(async () => {
    let count = 0
    async function increment() {
      const before = count
      await Promise.resolve()
      count = before + 1
    }
    await Promise.all([increment(), increment()])
    return count
  }, count => count === 2 ? null : "Lost increment")
}
```

Try moving the read and write into one atomic update after the await. Confirm that the production store actually provides that atomic operation.

## Scope

The deterministic, confined VM runs pure JS and erasable TypeScript. File checks support static relative `.ts` and `.js` imports and directory indexes. Source strings and browser workers have no file resolver. Ordinary enums and simple private instance fields are supported. Use plain objects for namespaces. There is no host I/O or external npm runtime loading. Promise exploration covers the modeled microtasks. Represent timers, network arrivals, and process failures explicitly.

Search is bounded. A pass applies to the modeled actors, choices, scheduling points, and assumptions. It cannot prove unbounded liveness, fairness, or correctness of omitted production behavior.
