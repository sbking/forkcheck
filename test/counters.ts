const model = (...lines: readonly string[]) => `export default function model(m) {\n${lines.join("\n")}\n}\n`

type Counters = readonly [captured: number, resumed: number, worlds: number]

export interface ExactCounterCase {
  readonly name: string
  readonly source: string
  readonly counters: {
    readonly search: Counters
    readonly replay?: Counters
    readonly probe?: { readonly prefix: readonly number[]; readonly counters: Counters }
  }
}

export const exactCounterCases: readonly ExactCounterCase[] = [
  {
    name: "three-way choice",
    source: model("  m.choose('n', [1, 2, 3])"),
    counters: { search: [1, 3, 3], probe: { prefix: [1], counters: [1, 1, 1] } },
  },
  {
    name: "two forks, one failing leaf",
    source: model(
      "  const a = m.choose('a', [1, 2, 3])",
      "  const b = m.choose('b', [1, 2])",
      "  m.assert(!(a === 3 && b === 2), 'a3 b2')"
    ),
    counters: { search: [5, 9, 9], replay: [3, 2, 2], probe: { prefix: [2], counters: [3, 3, 3] } },
  },
  {
    name: "empty async schedule",
    source: model("  m.exploreAsync(async () => 7, (value) => (value === 7 ? 'seven' : null))"),
    counters: { search: [2, 1, 0], replay: [1, 0, 0], probe: { prefix: [0], counters: [2, 1, 0] } },
  },
  {
    name: "branching async schedule",
    source: model(
      "  m.exploreAsync(async () => {",
      "    const log = []",
      "    const task = async (n) => { await null; log.push(n) }",
      "    await Promise.all([task(1), task(2)])",
      "    return log.join(',')",
      "  }, (value) => (value === '2,1' ? 'reordered' : null), { microtaskOrder: 'adversarial' })"
    ),
    counters: { search: [7, 14, 14], replay: [1, 0, 0], probe: { prefix: [0], counters: [6, 11, 11] } },
  },
  {
    name: "bounded async schedule with two ready jobs",
    source: model(
      "  m.exploreAsync(async () => {",
      "    const task = async () => { await null }",
      "    await Promise.all([task(), task()])",
      "  }, () => null, { maxBranches: 1, microtaskOrder: 'adversarial' })"
    ),
    counters: { search: [4, 4, 3], probe: { prefix: [0], counters: [4, 4, 3] } },
  },
]

export interface CapCase {
  readonly name: string
  readonly source: string
  readonly maxCounterexamples: number
  readonly capped: boolean
}

export const capCases: readonly CapCase[] = [
  { name: "one failing leaf", source: model("  m.assert(false, 'only')"), maxCounterexamples: 1, capped: false },
  {
    name: "the last leaf fails",
    source: model("  const x = m.maybe('x')", "  m.assert(!x, 'second')"),
    maxCounterexamples: 1,
    capped: false,
  },
  {
    name: "two failing leaves, cap 2",
    source: model("  m.maybe('x')", "  m.assert(false, 'both')"),
    maxCounterexamples: 2,
    capped: false,
  },
  {
    name: "two failing leaves, cap 1",
    source: model("  m.maybe('x')", "  m.assert(false, 'both')"),
    maxCounterexamples: 1,
    capped: true,
  },
  {
    name: "a failure before a passing leaf, cap 1",
    source: model("  m.assert(m.maybe('x'), 'first')"),
    maxCounterexamples: 1,
    capped: true,
  },
  {
    name: "a failure before another fork, cap 1",
    source: model("  const a = m.choose('a', [1, 2])", "  m.choose('b', [1, 2])", "  m.assert(a === 2, 'a1')"),
    maxCounterexamples: 1,
    capped: true,
  },
]
