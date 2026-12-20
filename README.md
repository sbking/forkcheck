# ForkCheck

Find and replay concurrency bugs in JavaScript and TypeScript models. ForkCheck explores actor interleavings, Promise schedules, and faults you choose. When an assertion fails, it prints the steps, local variables, and state changes that led there.

[Try the interactive checker](https://forkscript.com/forkcheck/web/) · [Agent guide](https://forkscript.com/forkcheck/llms.txt)

## Reproduce a stale write

Run these commands separately with Node.js 22 or newer. The first two deliberately exit with code 1.

```sh
npx forkcheck scenario fencing-lock
npx forkcheck scenario fencing-lock --replay 0,1,0,1,1
npx forkcheck scenario fencing-lock --variant fixed
```

Writer A pauses with token 1. Its lease expires, and writer B writes with token 2. When A resumes, storage accepts the stale token and moves the fence from 2 back to 1. The second command replays that one schedule. The fixed model rejects stale writes and passes all 14 modeled branches.

For another failure, copy the command after `Replay:` and prefix it with `npx` if needed. Keep the model unchanged for replay. After a fix, rerun the full search without `--replay`.

## Start a model

```sh
npx forkcheck init --skill
npx forkcheck example.forkcheck.ts
```

`init` creates `example.forkcheck.ts`. In this starter, two actors read the same counter before either writes. Replace `count = before + 1` with `count += 1` and rerun the check. Both increments should now survive every modeled ordering.

`--skill` also installs [the ForkCheck skill](skills/forkcheck/SKILL.md) in `.agents/skills/forkcheck/`. Add `--agents-md` to append project instructions once. To put everything in a subdirectory, use `npx forkcheck init checks --skill --agents-md`. Existing starters and skills are protected unless you pass `--force`.

## Use a coding agent

> Read https://forkscript.com/forkcheck/llms.txt, then use ForkCheck to model-check the concurrent TypeScript flows in this repo. Show me each failing schedule with its replay command, and ask before changing code.

An agent without web access can run `npx forkcheck guide` to read the full skill from the installed package. To install only the skill, run `npx skills add sbking/forkcheck --skill forkcheck`.

## Model a local helper

Use `npm install --save-dev forkcheck` for editor types and a local CLI. Keep the model’s default export synchronous. It can import pure helpers from your application.

**bank.ts**

```ts
export function credit(balance: number, amount: number) {
  return balance + amount
}
```

**model.ts**

```ts
import type { CheckAPI } from "forkcheck"
import { credit } from "./bank.js"

export default function model(check: CheckAPI) {
  let balance = 0
  check.watch(() => ({ balance }))
  for (const name of ["A", "B"]) {
    check.spawn(name, () => {
      const before = balance
      check.yield("read balance", { before })
      balance = credit(before, 10)
      check.step("deposited")
    })
  }
  check.join()
  check.assert(balance === 20, "A deposit was lost")
}
```

```sh
npx forkcheck model.ts
npx forkcheck check model.ts example.forkcheck.ts --json
npx forkcheck list
npx forkcheck show fencing-lock --variant fixed
```

Both deposits can read zero, so the second write can erase the first. Use `balance = credit(balance, 10)` at the write to model an atomic update. Verify that the actual storage operation provides that guarantee.

File checks and replays resolve static relative imports such as `./bank`, `./bank.ts`, `../fees`, and directory indexes. The `./bank.js` import above falls back to `bank.ts` when there is no JavaScript file. ForkCheck erases type-only imports.

## CheckAPI at a glance

| Call | Meaning |
| --- | --- |
| `spawn(name, body, options?)` | Start a synchronous actor with its own stack. A daemon may remain blocked at quiescence. |
| `yield(label?, detail?)` | Allow another actor to run. A plain-object detail captures locals. |
| `waitUntil(predicate)` | Block an actor until a condition holds. Stuck ordinary actors trigger a deadlock failure. |
| `join()` | Drain actors before a final assertion. Also called automatically when the model returns. |
| `choose(label, values)`, `maybe(label)` | Explore a nonempty set of choices or both Boolean outcomes. |
| `watch(readState)`, `step(label)`, `locals(vars)` | Record shared state changes, events, and actor-local values. A step does not yield. |
| `assert(condition, message)`, `assume(condition)`, `prune()` | Fail a branch, discard it on a false condition, or discard it unconditionally. |
| `stateKey(() => [phase, count])` | Merge equivalent states at choices, steps, actor turns, and completion. |
| `dedup(key)`, `visited(key)`, `stateKey(key)` | Mark an explicit checkpoint and prune duplicate visits. |
| `exploreAsync(work, verdict, options?)` | Explore an async function’s Promise schedules. Return `null` from the verdict on success or a failure message. |

## Promise order and replay

`check.exploreAsync(work, verdict, { maxBranches, microtaskOrder })` drains Promise jobs in enqueue order by default (`"fifo"`). For example, the first of two already fulfilled promises wins `Promise.race`. Model external arrivals with a choice and deferred promises. This example checks both arrival orders.

```ts
import type { CheckAPI } from "forkcheck"

export default function model(check: CheckAPI) {
  const first = check.choose("reply", ["A", "B"])
  check.exploreAsync(async () => {
    function gate() {
      let open!: (value: string) => void
      const wait = new Promise<string>(resolve => { open = resolve })
      return { wait, open }
    }
    const a = gate(), b = gate()
    const winner = Promise.race([a.wait, b.wait])
    if (first === "A") a.open("A")
    b.open("B")
    if (first === "B") a.open("A")
    return await winner
  }, value => value === first ? null : "Wrong reply won")
}
```

Set `microtaskOrder: "adversarial"` to try arbitrary ready-job permutations. This stress test can produce impossible JavaScript executions. Confirm a failure under FIFO with realistic I/O ordering before treating it as a bug. Allocate mutable state inside the callback.

The verdict receives `(value, schedule)`. The numeric schedule is empty for FIFO and contains only choices in adversarial mode. In JSON, `jobIndices` and `jobLocations` cover every dispatch, including forced jobs. Locations use one-based lines and zero-based UTF-16 columns. Jobs without a model location have a null entry. Printed columns start at one.

Use the full decision list for replay. A nonempty legacy schedule implies adversarial mode when the model omits the option. Replaying a late adversarial failure can cost more because the VM traces schedules through the recorded outcome and ForkCheck checks the picks.

Both VMs freeze `Date.now()` and `new Date()` at Unix epoch zero and seed `Math.random()` with zero. Use `--now-ms=1234 --seed 42` or `{ nowMs: 1234, seed: 42 }` for a different clock and stream. Use integral Date-range milliseconds and a nonnegative safe integer seed. Preserve these settings for replay. Timeouts still use real time.

## Search and exit codes

The default `--strategy iddfs` uses a bounded hybrid. It searches breadth first through six decisions, queues up to 512 continuations per layer, and follows deeper or overflow paths depth first. Use `--strategy bfs` when you need a globally shortest failure and can afford the frontier, or `--strategy dfs` for depth first throughout.

The defaults allow 4,096 branches and 48 decisions per path. `--max-branches` also controls the schedule limit of each `exploreAsync` call. A per-call `{ maxBranches }` overrides that inner limit only. Use `--max-depth`, `--timeout-ms`, and `--max-live-objects` to tune the other limits. Use `--all --max-counterexamples 5` to collect up to five failures or `--record-tree --json` for the decision tree.

The Rust search defaults to 4,000,000 live objects. TypeScript checks reachable objects at VM checkpoints when a limit is supplied. Both accept 1 through 4,294,901,759, but their heaps count objects differently. The TypeScript VM also limits pending promises to 10,000. For very large adversarial runs, split independent scenarios or use Rust.

For a finite graph, register a pure reader such as `check.stateKey(() => [step, ones])`. Equal keys must imply identical future behavior. Include relevant locals, inputs, and loop positions, especially when several callers use the same helper. ForkCheck adds the instrumented call site, actor suspension sites, statuses and captured locals. Manual checkpoints use only the supplied key. Use plain acyclic data. A lossy key can hide real failures, so test a known bug before trusting the reduction. `metrics.statesVisited` counts distinct keys, and `metrics.dedupPruned` counts duplicate visits. A shorter path may reopen a state with more depth left. Replay bypasses deduplication.

| Exit | Meaning |
| --- | --- |
| 0 | PASS within the model |
| 1 | A counterexample was found |
| 2 | TRUNCATED by a budget or VACUOUS because all paths were discarded by assumptions |
| 3 | Invalid input, configuration, or execution error |

Investigate `VACUOUS` before opting in to `--allow-vacuous`. Closing a finite cycle by deduplication alone can legitimately produce `PASS` with zero completions.

Multiple files are checked in order. Errors take priority, then counterexamples, truncation, and vacuity. A single `--json` result has a `status`. A batch adds `counts` and a `results` array with each file’s verdict. To replay a failure, use the complete `counterexamples[0].decisions` array. It includes the Promise schedule, which `branchPath` alone omits.

## Use it from code

```ts
import { checkFile, formatResult, replayFile } from "forkcheck"

const result = await checkFile("model.ts", { maxBranches: 4096 })
console.log(formatResult(result))
const failure = result.counterexamples[0]
if (failure) await replayFile("model.ts", failure.decisions)
```

- **`forkcheck`** also provides `checkSource(source)` and `replay(source, decisions)` for self-contained model strings, plus `scenarios`, `findScenario(id)`, `variantOf(scenario, variant)`, and `agentGuide`.
- **`forkcheck/effect`** exposes Effect v4 services, layers, schemas, and tagged errors. Use `ForkCheckEngine` with `ForkCheckNodeLayer` for file checks.
- **`forkcheck/browser`** provides `checkSource`, `replay`, `SourceCheckEngine`, and `ForkCheckBrowserLayer` for web workers.

## Scope and limits

ForkCheck runs pure JS and erasable TypeScript in a confined ForkScript VM. Keep the exported function synchronous. Use `exploreAsync` for real Promise scheduling and `spawn` with `yield` for explicit boundaries. Numeric and string enums work. Base class declarations can use private instance fields with literal initializers and direct field access. Use a WeakMap for more complex private state and plain objects for namespaces. There are no host I/O calls, dynamic module loading, or external npm runtime imports. Stub storage, time, and network effects with explicit state and choices. Relative modules may refer to each other through deferred reads, such as mutually recursive functions. Avoid reading cyclic exports during initialization. Source strings and browser checks have no filesystem resolver.

A pass covers only the actors, faults, and boundaries you modeled. Check that some branches completed and that assumptions reflect the real system. Search is bounded and cannot establish unbounded liveness or fairness. A truncated search is inconclusive.

## Optional Rust runner

The default `--vm auto` prefers the native runner and uses the bundled TypeScript VM when the runner is unavailable. Use `--vm ts` to force TypeScript or `--vm rust` to require Rust. To build locally, run these commands in the repository root.

```sh
pnpm run build:rust
export FORKCHECK_RUST_RUNNER="$PWD/rust-runner/target/release/forkcheck-rust-runner"
npx forkcheck scenario fencing-lock --variant fixed --vm rust
```

The equivalent Cargo command is `cargo build --release --locked --manifest-path rust-runner/Cargo.toml`. ForkCheck checks `FORKCHECK_RUST_RUNNER` first, then the optional `@forkcheck/runner-<platform>-<arch>` package, bundled `bin/`, the repository’s release binary, and `forkcheck-rust-runner` on `PATH`.

Run `pnpm run pack:runner` on each target to build its platform-specific npm tarball. To test both local tarballs, pass the main package and runner archives to `pnpm run test:packed` in that order.

## Development

This integration uses a sibling `../forkscript` checkout at `45962c7f1243a41e03dfaebed74703cff0ddce9a` for the bundled TS VM and the native crate. Build that checkout with Bun before installing ForkCheck. Use the pnpm version pinned in `package.json`. Packed consumers need only the resulting package and, optionally, the native runner.

```sh
(cd ../forkscript && bun install --frozen-lockfile && bun run build)
pnpm install --frozen-lockfile
pnpm run check
pnpm run test:packed
pnpm run test:rust
```

`check` covers formatting, lint, typechecking, the build, and unit tests. After editing guest code, models, or the skill, run `pnpm run build:guest` and include the regenerated bundle. The packed test installs the tarball in a temporary consumer project. The Rust test builds the optional runner and compares both VMs.

Built by [@sbkingio](https://x.com/sbkingio) · [MIT license](LICENSE)
