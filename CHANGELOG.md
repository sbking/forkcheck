# Changelog

## 0.2.3 - 2026-12-24

**Some models could pass when they should fail.** Re-run models that use `stateKey`, `using`, imports between files, string enums with aliases, or a replaced `check` method.

### Wrong passes fixed

- A model could pass when cleanup hid a pending return, throw, break or continue, or when a choice hid an earlier operand or a different list of options.
- Generator helpers, circular imports back to the model and a second join after a worker threw could hide failures.
- State keys could merge a shared object with a copy or erase differences in property order, prototypes, hidden properties and frozen data. Searches that distinguish insertion order can visit more states.
- Recording an async result could run a getter before the verdict and hide a failure.
- **A model that replaces a method of `check` now calls its own method.** After `check.assert = mine`, or `check = { ...check, assert: mine }`, a direct call such as `check.assert(ok)` still ran the original.
- In models that use imports, reading an exported variable before its declaration runs throws, as in JavaScript. It used to give `undefined`, which could hide a bug. Importers also see values that a module assigns by destructuring, or assigns to its default function or class.
- When two `export *` lines supplied different variables under one name, ForkCheck used the first, so a barrel file could check the wrong model. It now exports neither, as in JavaScript, and importing the name is an error. If the files are nested so that JavaScript engines disagree on what `import * as` includes, ForkCheck refuses the import.
- A string enum member that refers to another could change it. `enum State { Open = "Open", Legacy = Open }` gave `State.Open` the value `"Legacy"`. String members no longer add extra properties either. A member without a value after a string is an error, as in TypeScript. ForkCheck refuses a member whose string comes from another file, because it can't tell how TypeScript would compile it. Write the string in the enum instead.
- An imported function called as `` run`text` `` or `run?.()` got an object as `this` instead of `undefined`.
- `Object.keys` and `Object.values` of an `import * as` object now follow JavaScript's order, which is sorted by name. They used to follow the order of the source.
- A runtime `module "name" { ... }` without `declare` was dropped silently. It is now refused, like other runtime namespaces.

### Changes that can affect your runs

- **`using` and `await using` are refused.** They never released anything, so a model could pass when it should fail, or report a deadlock that can't happen. The error points at the declaration. Use `try` and `finally` instead, and re-run any model that used them.
- Generator functions used as models or actor bodies now give an error. Their bodies never ran.
- **A long flag with one dash is an error.** `forkcheck model.ts -vm ts` used to print the version, exit 0 and check nothing. It now exits 3 and suggests `--vm`. Only `-help` and `-version` still work with one dash. Check your CI commands for this typo.
- A native runner that can't start, such as an empty or damaged file or one built for another system, no longer exits 1, the code for a counterexample. The default falls back to the TypeScript VM. `--vm rust` exits 3.
- If ForkCheck itself crashes, it exits 3 and prints the reason on stderr.
- Uncaught JavaScript exceptions after a decision now include a replay command and keep earlier counterexamples with `--all`. Unknown names, such as `Proxy` or a misspelled variable, and VM limits that ForkCheck recognizes, such as `Symbol("lease")`, still exit 3. The README describes the limits it can't tell from a mistake in the model.
- Choices assigned to fields of a `const` object, including a `for...of` binding, or passed directly to a fixed helper or array `push` can still merge states. ForkCheck skips visits with unaccounted arguments or operands, mutable receivers, generator or async helpers and uncertain callers such as `forEach` callbacks and actor factories. These searches may hit a limit sooner.

### Other fixes

- Circular imports can call functions before their module runs, and an import below other statements loads before them, as in JavaScript.
- Results now report unhandled Promise rejections, skipped state keys and incomplete tree recordings. Repeated warnings include a count. Path inspection and prefix expansion show async schedule limits.
- Default runs work on older Linux systems, where the runner used to stop with "version `GLIBC_2.35' not found".
- `export const a = 1, b = 2` works in models that use imports. It used to fail with "Unknown identifier 'b'".
- The words `module` and `namespace` no longer make valid TypeScript fail, for example in a comment above `value! / 2`. A namespace inside `declare namespace` works too.
- Traces and `stateKey` now recognize destructured methods and local aliases of `check` and its methods.
- A file that re-exports its model works when it also has a function with the same name. It used to stop with "c.__at is not a function".
- A model file can start with a `#!` line.
- Imports from `.` and `..` work. An import that ends in a slash no longer finds a file beside the missing directory.
- `--timeout-ms` above 2147483647 no longer times out at once on the TypeScript VM.
- A timeout message says how to get partial counts.
- The README lists where ForkScript differs from JavaScript in ways that can change a result, such as sorting numbers without a comparator.

## 0.2.2 - 2026-12-23

- **A model could pass when it should fail.** After an actor paused, it kept its own copy of the objects it had created, so changes by other actors through a shared reference were missed. The same fault could report a false failure or deadlock, including when an actor waited for a variable its child changes. Both VMs were affected. Re-run models where an actor creates an object or variable, shares it with another actor and then uses it after `yield` or `waitUntil`.
  One rare case remains: if two actors share a built-in iterator, such as `list.values()`, and one pauses while looping over it, that loop keeps its own position. Share the array or an index instead.
- Large output is no longer cut off when you pipe it and the check does not pass.

## 0.2.1 - 2026-12-23

- The Rust runner no longer stops with "Internal interpreter error" when a `finally` block contains a function that declares its own local variables, such as a cleanup helper. The TypeScript VM was not affected.
- A malformed result from the TypeScript VM is reported as an execution error instead of an unhandled defect.
- Both VMs now use ForkScript at `03a772e7`, which includes later upstream PsychoScript fixes.
- Traces keep the contents of deeply nested watched values that 0.2.0 left out.

## 0.2.0 - 2026-12-20

- Models can use `declare namespace`, `export declare namespace` and `declare module` for types. Runtime namespaces and modules still produce a syntax error.
- Automatic state keys preserve the order of parked predicates. Failed watcher diagnostics and unsupported continuation captures stop the search even if the model catches the exception. Async work must return a genuine Promise.

- Automatic state reduction waits for predicate scans, projections, watchers and async verdicts to finish. A checkpoint in one predicate can no longer hide another actor becoming runnable or a deadlock.
- Returning from `finally` preserves failures, pruning and depth limits. Catching an invalid API call, including one in async work, still ends the search with a diagnostic.

- State reduction now distinguishes the enclosing join when rechecking parked actors. Invalid paths and unsettled async schedules stop the search even if the model catches the error. Ordinary Promise rejections remain catchable on their own branch.

### Migrating from 0.1

- `exploreAsync` drains ready Promise jobs in **FIFO** order by default. A race between two already fulfilled promises now has one winner. Model competing external completions with `await check.io("read", () => value)`. For the old stress search, use `--microtask-order adversarial` or set `microtaskOrder` on the call. A per-call setting takes precedence. Adversarial findings can include impossible JavaScript job orders.
- Keep choices, steps, assertions and watchers outside async work. Inside it, use `check.io` for arrivals and return data to the verdict. A verdict must return a failure string or `null`.
- The new default search strategy is `hybrid`. It searches shallow layers first, then switches to depth first. Choose `--strategy bfs` if a shortest counterexample matters or `--strategy dfs` for depth first throughout.
- Searches discarded entirely by assumptions or explicit pruning now report `VACUOUS` and exit **2**. Review `metrics.assumptionsPruned` before choosing `--allow-vacuous`. A finite cycle closed by state reduction can pass with zero terminal branches.
- Register one pure reader with `check.stateKey(() => state)` for automatic state reduction. For a manual checkpoint use `check.dedup(key)`. These are the only two forms. Review that equal keys imply the same possible future behavior.
- Time and random draws are deterministic by default. Use `--now-ms` and `--seed` to select other inputs. Replay the printed command with the same model. Promise replay now follows the recorded picks directly. Old nonempty Promise schedules select adversarial order if no order is specified.
- The default for `--vm` changed from `ts` to `auto`.
- `--vm auto` prefers the native runner and announces a fallback to TypeScript when discovery or launch fails. Errors after launch surface directly. Results include the effective VM, async order when applicable, and the responsible bound for truncated searches.
- The outer branch budget also sets each async region's limit unless the call supplies `maxBranches`. Both VMs support `--max-live-objects`. Out-of-range inspection indices now fail explicitly.
