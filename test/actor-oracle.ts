import { expect } from "vitest"

import { checkSource } from "../src/index.ts"

// Generate the actor bodies once. Ordinary JS uses generator suspension at
// yields and false waits, with no ForkScript VM, snapshots or key handling.
const generate = (seed: number) => {
  let state = Math.imul(seed, 0x9e3779b1)
  const pick = (...values: string[]) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return values[Math.floor((state / 2 ** 32) * values.length)]!
  }

  const update = () =>
    pick(
      "x.n++",
      "y.n = (x.n + 1) % 3",
      "x.n += y.n",
      "seen.push(x.n)",
      "seen.push(x === y)",
      "if (c.maybe('flip')) y.n++",
      "if (x.n === 0) seen.push(y.n)"
    )
  const pause = () => pick("c.yield()", "if (x.n === 0) c.yield()", "c.yield()")
  const gate = "c.waitUntil(() => open)"
  const program = [
    "let open = false",
    "const x = {n:0}, seen = []",
    "const y = c.maybe('share') ? x : {n:0}",
    "KEY",
    'c.spawn("writer", () => {',
    update(),
    pause(),
    "open = true",
    update(),
    "})",
    'c.spawn("reader", () => {',
    pick(gate, pause(), "try { if (!open) return } finally { " + gate + "; c.yield() }"),
    update(),
    pause(),
    update(),
    "})",
    "c.join()",
  ].join("\n")
  const final = "JSON.stringify([x.n, y.n, open, x === y, seen])"
  const model = (keyed: boolean) => `export default c => {
    ${program.replace("KEY", keyed ? "c.stateKey(() => [x,y,open,seen])" : "")}
    c.assert(false, ${final})
  }`

  const js = program
    .replace("KEY", "")
    .replaceAll("() => {", "function* () {")
    .replaceAll("c.yield()", "yield null")
    .replaceAll(gate, "while (!open) yield () => open")
  return {
    model,
    run: new Function("c", `"use strict";\n${js}\nreturn ${final}`) as (c: Scheduler) => string,
  }
}

type Predicate = () => boolean
type Actor = Generator<Predicate | null, void>
interface Scheduler {
  spawn(name: string, actor: () => Actor): void
  maybe(): boolean
  join(): void
}

// Restart from the beginning for each prefix. At the first visit to a
// decision, queue its other options and continue down option zero.
const enumerate = (run: (c: Scheduler) => string) => {
  const pending: number[][] = [[]]
  const outcomes = new Map<string, string>()
  while (pending.length) {
    const prefix = pending.pop()!
    const decisions: number[] = []
    const choose = (count: number) => {
      if (decisions.length >= prefix.length) {
        for (let i = 1; i < count; i++) pending.push([...decisions, i])
      }
      const selected = prefix[decisions.length] ?? 0
      decisions.push(selected)
      return selected
    }
    const queue: Array<{ actor: Actor; wait: Predicate | null }> = []
    const end = run({
      spawn(_name, make) {
        queue.push({ actor: make(), wait: null })
      },
      maybe() {
        return choose(2) === 1
      },
      join() {
        while (queue.length) {
          const ready = queue.filter((item) => item.wait === null || item.wait())
          if (ready.length === 0) throw new Error("The generated writer must open the gate")
          const selected = ready[ready.length === 1 ? 0 : choose(ready.length)]!
          queue.splice(queue.indexOf(selected), 1)
          const step = selected.actor.next()
          if (!step.done) queue.push({ actor: selected.actor, wait: step.value })
        }
      },
    })
    outcomes.set(decisions.join(","), end)
  }
  return outcomes
}

export const compareActorSchedules = async (vm: "ts" | "rust") => {
  let pruned = 0
  for (let seed = 1; seed <= 16; seed++) {
    const { model, run } = generate(seed)
    const expected = enumerate(run)
    for (const keyed of [false, true]) {
      const source = model(keyed)
      const result = await checkSource(source, { vm, findAll: true, maxCounterexamples: 1024 })
      const context = `seed ${seed}, ${vm}\n${source}`
      expect(result.truncated, context).toBe(false)
      const actual = new Map(result.counterexamples.map(({ decisions, message }) => [decisions.join(","), message]))
      // A keyed run may visit fewer schedules. Every retained schedule
      // must still agree with JS, and every distinct outcome must survive.
      if (!keyed) {
        expect(actual, context).toEqual(expected)
        expect(result.metrics.branches, context).toBe(expected.size)
      } else {
        pruned += result.metrics.dedupPruned
        for (const [path, value] of actual) expect(value, context + "\n" + path).toBe(expected.get(path))
        expect(new Set(actual.values()), context).toEqual(new Set(expected.values()))
      }
    }
  }
  expect(pruned).toBeGreaterThan(0)
}
