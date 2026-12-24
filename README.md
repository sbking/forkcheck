# ForkCheck

Find and replay concurrency bugs in JavaScript and TypeScript models. ForkCheck explores actor interleavings, Promise schedules, and faults you choose. When an assertion fails, it prints the steps, local variables, and state changes that led there.

[Try the interactive checker](https://forkscript.com/forkcheck/web/) · [Agent guide](https://forkscript.com/forkcheck/llms.txt)

## Reproduce a lost deposit

Run these commands separately with Node.js 22 or newer. The first deliberately exits with code 1.

```sh
npx forkcheck scenario bank-transfer
npx forkcheck scenario bank-transfer --variant fixed
```

The transfer reads the balance before waiting for approval. If a deposit clears during that wait, the transfer overwrites it. The trace names both arrivals. Copy the printed replay command to run that exact order again, prefixing it with `npx` if needed.

Model a pending operation with `check.io`. This smaller example keeps just the checking account.

```ts
import type { CheckAPI } from "forkcheck"

export default function model(check: CheckAPI) {
  check.exploreAsync(async () => {
    let balance = 100
    async function transfer() {
      const before = balance
      await check.io("transfer approved", () => undefined)
      balance = before - 30
    }
    async function deposit() {
      await check.io("deposit cleared", () => undefined)
      balance += 20
    }
    await Promise.all([transfer(), deposit()])
    return balance
  }, balance => balance === 90 ? null : "Lost deposit")
}
```

Move the read after approval and rerun the full search without `--replay`. Both arrival orders should pass. Verify that storage really provides the atomic update your model assumes.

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

Run `npm install --save-dev forkcheck` for editor types and a local CLI. Your model can import pure helpers from your application. Use ordinary synchronous functions for the model and its actors. ForkCheck rejects generator functions as entry points because calling one creates an iterator without running the body.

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

File checks and replays resolve static relative imports such as `./bank`, `./bank.ts`, `../fees`, and directory indexes, including `.` and `..`. A specifier that ends in a slash, such as `./bank/`, always names a directory. The `./bank.js` import above falls back to `bank.ts` when there is no JavaScript file. ForkCheck erases type-only imports.

You can destructure the parameter, as in `({ spawn, join }: CheckAPI)`, or give it or one of its methods another name. Traces still show the line of each call, and the same `stateKey` rules apply. ForkCheck can't follow the API into a helper outside the default export, a property such as `ctx.check`, a variable you reassign, or a model wrapped in another function. Calls made that way work, but they have no line number and never merge states. If your model replaces a method, as in `check.step = mine`, its calls run your method, and states stop merging once one does. If only some branches replace a method, record which version is installed in your key.

## CheckAPI at a glance

| Call | Meaning |
| --- | --- |
| `spawn(name, body, options?)` | Start a synchronous actor with its own stack. A daemon may remain blocked at quiescence. |
| `yield(label?, detail?)` | Allow another actor to run. A plain-object detail captures locals. |
| `waitUntil(predicate)` | Continue immediately if the condition holds. Otherwise block until it holds. Use `yield()` to pause unconditionally. Stuck ordinary actors trigger a deadlock failure. |
| `join()` | Drain actors before a final assertion. Also called automatically when the model returns. |
| `choose(label, values)`, `maybe(label)` | Explore a nonempty set of choices or both Boolean outcomes. |
| `watch(readState)`, `step(label)`, `locals(vars)` | Record shared state changes, events, and actor-local values. A step does not yield. |
| `assert(condition, message)`, `assume(condition)`, `prune()` | Fail a branch, discard it on a false condition, or discard it unconditionally. |
| `stateKey(() => [phase, count])` | Merge equivalent states at choices, steps, actor turns, and completion. |
| `dedup(key)` | Prune a repeat visit at an explicit checkpoint. |
| `io(label, resolve)` | Inside async work, settle a Promise when the modeled operation arrives. |
| `exploreAsync(work, verdict, options?)` | Explore an async function’s Promise schedules. Return `null` from the verdict on success or a failure message. |

## Promise order and replay

By default, `check.exploreAsync(work, verdict)` runs ready Promise jobs in enqueue order. The first entry in `Promise.race([Promise.resolve(1), Promise.resolve(2)])` always wins. A FIFO run with only ready jobs explores one schedule. JSON reports `deterministicFifoRegions` when ready jobs competed without an arrival choice.

When the queue empties, ForkCheck tries each pending `check.io` as the next arrival. It runs that callback, resolves its Promise with the return value or rejects it on a throw, and drains the resulting microtasks before choosing another arrival. For example, `await check.io("read balance", () => balance)` samples the balance **at arrival**. A retry created in a catch block competes only on paths that reached it.

Allocate mutable state inside `work`. Only `check.io` is available there. Make fault choices before entering the region. Return the observed state to `verdict(value, schedule)`, which must return `null` or a failure string. The schedule records choices between arrivals and, in adversarial mode, ready jobs. Look for `taskLabels` and `jobLocations` in the async trace. Getters appear as `<accessor>` so recording a result leaves the first read to the verdict.

Review `warnings` even on a pass. A background Promise can reject after the work has returned successfully. ForkScript reports unhandled rejections for the run as a whole. Identical warnings at the same location appear once with a `count` when repeated. Await the operation if its result should affect the verdict.

Use `--microtask-order adversarial` to stress arbitrary ready-job permutations. These can be impossible in JavaScript. Confirm a finding under FIFO with realistic arrivals. A per-call `{ microtaskOrder: "fifo" | "adversarial" }` takes precedence over the CLI or API default.

Replay follows the recorded picks directly. Keep the model and complete command unchanged. A legacy nonempty schedule implies adversarial order when no order is specified.

Both VMs freeze `Date.now()` and `new Date()` at Unix epoch zero and seed `Math.random()` with zero. Use `--now-ms=1234 --seed 42` or `{ nowMs: 1234, seed: 42 }` for a different clock and stream. Use integral Date-range milliseconds and a nonnegative safe integer seed. Preserve these settings for replay. Timeouts still use real time.

## Search and exit codes

The default `--strategy hybrid` searches shallow layers breadth first, then follows deeper paths depth first to limit memory use. Use `--strategy bfs` when you need a globally shortest failure and can afford the frontier, or `--strategy dfs` for depth first throughout.

The defaults allow 4,096 branches and 48 decisions per path. `--max-branches` also controls the schedule limit of each `exploreAsync` call. A per-call `{ maxBranches }` overrides that inner limit only. Use `--max-depth`, `--timeout-ms`, and `--max-live-objects` to tune the other limits. Use `--all --max-counterexamples 5` to collect up to five failures or `--record-tree --json` for the decision tree.

The two VMs count live objects differently. Large runs can hit a VM resource limit before exhausting their search budget. The diagnostic names the affected limit.

For a finite graph, register one pure reader such as `check.stateKey(() => [step, ones])`. **Equal keys must imply identical future behavior.** Include all relevant locals, inputs, loop positions and caller state. Save a consumed value like `queue.pop()` in a variable and include it until the calculation finishes. Test a known bug before trusting a reduction.

ForkCheck adds the call site, actor suspension sites, statuses, daemon flags, captured locals, random cursor and the order in which waiting predicates run. Captured locals are snapshots taken at `locals()` or the pause. If another actor can change a captured object later, include the live object in your key. If a local can refer to an object in the key, include both references in that same key so ForkCheck can tell a shared object from a copy.

At a choice, ForkCheck encodes the ordered options and your projection together. If an option is the same object as a value in the key, replacing it with an equal copy changes the key. An option that can't be encoded, such as a function, causes ForkCheck to skip that visit.

A local synchronous function declared inside the default export or assigned to a `const` there can use automatic reduction when every reference is a direct call or an actor body and every caller is safe to reduce. **Include the helper's arguments and the caller's position in your key whenever they affect what happens next.** Two calls to `worker(id)` can reach the same line inside the helper with different work left to do.

Assignments such as `s.ok = check.maybe("ok")` and `s.ok = flaky()` can reduce when `s` is a `const` and `flaky` is a safe local helper. A module-level, destructured or `for...of` constant works too. For `for (const node of nodes)`, include the current position in the key if it matters which node is next.

ForkCheck can reduce a choice in the first property of an object, after a literal operand or as the first argument to a fixed local helper, array `push` or Set `add`. With literal labels and options, it can also reduce `slots[i] = check.choose("n", [0, 1])`, `add(n, check.choose("d", [0, 1]))` and `s.n = (s.n + check.choose("d", [0, 1])) % 3`. Keep the index or earlier operand in the key. Use a string or number for `i`, a `const` for the receiver and an own data property for a field read, including in `s.n += check.maybe("bit") ? 1 : 0`.

ForkCheck skips automatic visits when it can't account for an operation still in progress.

- A `finally` block may have a pending return, throw, break or continue. This protection also applies while an actor or join is suspended there.
- An expression may hold an earlier argument, object property, array element or template substitution. Mutable receivers, dynamic assignment targets and calls through getters can also prevent reduction. For example, in `n + roll()` the helper can change `n` before it makes a choice. Save intermediate results in the key and put the choice in its own statement.
- A helper has an uncertain caller, runs as a generator or async function, or escapes as a value. Even an unused function that calls the helper can prevent reduction. Examples include spawning actors in a `forEach` callback and returning actor functions from a factory.
- The model can call itself again, including through a circular import back to the entry module. This can disable automatic reduction throughout the model.

These restrictions also cover helpers called from skipped positions. ForkCheck waits for predicates, projections, watchers and verdicts to finish. `metrics.unknownSiteSkips` counts visits skipped for missing source positions. `metrics.unsafeStateSkips` counts other visits skipped for incomplete control state or opaque data.

For `check.dedup(key)`, supply the **whole** key. Distinguish the actor, the position in its work and all other state that affects the future. For example, a publisher about to yield and a reader about to consume can see the same queue. Give those checkpoints distinct tags even if both include every queue field.

Use acyclic plain objects, arrays, Maps, Sets and primitive data. Keys preserve shared references within one projection, own property order, attributes and extensibility. Include identity comparisons explicitly if they involve objects outside the projection. Different insertion orders can multiply the number of states. If a dictionary represents only membership, `Object.keys(members).sort()` lets those orders merge. Accessors, functions, symbol values, unique symbol keys and custom prototypes are unsupported in keys.

`metrics.statesVisited` counts distinct keys and `metrics.dedupPruned` counts duplicate visits. A shorter path may reopen a state with more depth left. Replay bypasses deduplication. `treeOverflow: true` means the recording hit `maxTreeNodes` even if the search finished. In `expandPrefix` and `inspectPath`, a fork with `maxAsyncBranches` lists only part of its schedules. Check `bounds` for cutoffs even before the requested prefix.

A failed assertion or prune ends the branch even if a `finally` block returns. Invalid API calls and unsupported continuation captures stop the search with exit code 3 even if the model catches the error. Runaway recursion that exhausts the call stack also exits with code 3.

ForkScript lacks some of JavaScript. After a decision, ForkCheck exits with code 3 when it recognizes such a gap: a circular object, a class static block, a missing global such as `Proxy`, or a direct call such as `Symbol("lease")`, `Object.setPrototypeOf(a, b)` or `JSON.rawJSON(text)`. A misspelled variable, or calling something on a standard object that isn't a function, such as `Math.mox(1, 2)`, looks the same and also exits with code 3.

It can't recognize every gap. A missing method on a value, such as `buffer.transfer()` or `date.getYear()`, looks like a mistake in the model and appears as a counterexample. So does a missing function called through another name, and an unusual argument that a built-in rejects but JavaScript converts, such as `"a".repeat(undefined)`. If a counterexample is an exception from a standard function, check that it also happens in JavaScript.

You can catch ordinary JavaScript exceptions and rejected I/O. After a branch decision, an uncaught JavaScript exception becomes a replayable counterexample marked `exception: true`. With `--all`, other failures remain in the report. An exception before any decision remains an execution error.

| Exit | Meaning |
| --- | --- |
| 0 | PASS within the model |
| 1 | A counterexample was found |
| 2 | TRUNCATED by a budget or VACUOUS because all paths were discarded by assumptions |
| 3 | Invalid input, configuration, or execution error, including a crash or a long flag written with one dash. `-help` and `-version` are the only two that work |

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

ForkCheck runs pure JS and erasable TypeScript in a confined ForkScript VM. Keep the exported function synchronous. Use `exploreAsync` for real Promise scheduling and `spawn` with `yield` for explicit boundaries. Numeric and string enums work as `tsc` compiles them, except that some forms give an error: an exported enum declared in several parts, a member named like its enum, and a member whose string comes from another file or a computed constant. Write such a string in the enum itself. Base class declarations can use private instance fields with literal initializers and direct field access. Use a WeakMap for more complex private state and plain objects for namespaces. `using` and `await using` are refused because the VM would never dispose the value. Release it in a `finally` block. There are no host I/O calls, dynamic module loading, or external npm runtime imports. Stub storage, time, and network effects with explicit state and choices. Relative modules may refer to each other through deferred reads, such as mutually recursive functions. Reading a cyclic export before its declaration runs throws, as in JavaScript. The object from `import * as` lists names in JavaScript's order, but `Object.getOwnPropertyDescriptor` can describe its properties differently. ForkCheck refuses it when nested `export *` lines supply one name from different files and JavaScript engines disagree on whether it is included. Source strings and browser checks have no filesystem resolver.

### Where results differ from JavaScript

ForkScript behaves differently from JavaScript in a few places. Each one can turn a failure into a pass, or a pass into a failure.

| In a model | JavaScript | ForkCheck | Do this instead |
| --- | --- | --- | --- |
| `[3, 10, 2].sort()` or `toSorted()` on numbers or BigInts | Compares them as text: 10, 2, 3 | Compares them as numbers: 2, 3, 10 | Pass a comparator, such as `(a, b) => (a < b ? -1 : a > b ? 1 : 0)`. Don't use `a - b` for BigInts, because a comparator can't return one. If your real code has none, use `(a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)` in the model to see what it does. |
| A comparator that returns a boolean, such as `(a, b) => a > b` | Usually leaves the order as it was | Sorts | Return a negative number, zero or a positive number. Check your real code for the same mistake. |
| A Promise given an object whose `then` is a getter | Runs the getter at once | Runs the getter in a later Promise job | Use an ordinary `then` method. To model a value read at a certain moment, copy it into a variable first. |
| `Promise.race([])` | Stays pending forever | Rejects with a `TypeError` | Don't race an empty list. To model a reply that never comes, leave it out of the race. |
| Two actors looping with `for...of` over one built-in iterator, such as `jobs.values()`, that pause inside the loop | Each item goes to one actor | Items can be handled twice | Share the array and an index, or call `next()` yourself. |
| `{ __proto__: base }` or `object.__proto__ = base` | Sets the prototype | Adds an ordinary property named `__proto__` | Use `Object.create(base)` or a class. |
| A standard property ForkScript lacks, such as `Symbol.hasInstance` or `Symbol.dispose` | Has a value | Is `undefined` | Don't build on it in a model. For example, `instanceof` ignores a class's own `[Symbol.hasInstance]`. |

Objects cannot refer back to themselves, including through other objects. Use IDs for back references, such as a child’s `parentId`.

A pass covers only the actors, faults, and boundaries you modeled. Check that assumptions reflect the real system and that the intended paths were reached. Search is bounded and cannot establish unbounded liveness or fairness. A truncated search is inconclusive.

## Optional Rust runner

The default `--vm auto` prefers the native runner. It announces a fallback to TypeScript if the runner is missing or can't start, for example because it is damaged or built for another system. Errors after that surface directly. With `--vm rust`, a runner that can't start exits with code 3. Text and JSON results identify the VM used. Use `--vm ts` to force TypeScript or `--vm rust` to require Rust. To build locally, first check out the sibling repository described under [Development](#development), then run these commands in the repository root.

```sh
pnpm run build:rust
export FORKCHECK_RUST_RUNNER="$PWD/rust-runner/target/release/forkcheck-rust-runner"
npx forkcheck scenario fencing-lock --variant fixed --vm rust
```

A runner you build or choose yourself must come from the same ForkCheck version as the package. ForkCheck doesn't check this, and an older runner silently leaves out newer warnings, such as those for unhandled Promise rejections.

The equivalent Cargo command is `cargo build --release --locked --manifest-path rust-runner/Cargo.toml`. ForkCheck checks `FORKCHECK_RUST_RUNNER` first, then the optional `@forkcheck/runner-<platform>-<arch>` package, bundled `bin/`, the repository’s release binary, and `forkcheck-rust-runner` on `PATH`.

Run `pnpm run pack:runner` on each target to build its platform-specific npm tarball. On Linux this needs `rustup`, and builds a static program that runs on any distribution. To test both local tarballs, pass the main package and runner archives to `pnpm run test:packed` in that order.

## Development

Check out [ForkScript at `b085b5ef`](https://github.com/sbking/forkscript/commit/b085b5efec574e002dd1973083acd4244a4578c9) beside ForkCheck as `../forkscript`. Build it with Bun before installing ForkCheck with the pnpm version in `package.json`. The workspace overrides the exact ForkScript development dependency with that checkout. Cargo uses its matching crate. The published CLI bundles the TypeScript VM, so consumers need no sibling checkout.

```sh
(cd ../forkscript && bun install --frozen-lockfile && bun run build)
pnpm install --frozen-lockfile
pnpm run check
pnpm run test:packed
pnpm run test:rust
```

`check` covers formatting, lint, typechecking, the build, and unit tests. After editing guest code, models, or the skill, run `pnpm run build:guest` and include the regenerated bundle. The packed test installs the tarball in a temporary consumer project. The Rust test builds the optional runner and compares both VMs.

Built by [@sbkingio](https://x.com/sbkingio) · [MIT license](LICENSE)
