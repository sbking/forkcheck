import { Array as Arr, Effect, Option, Schema, SchemaParser, SchemaTransformation } from "effect"

import { VmDiagnostic } from "../runtime/vm-result.ts"
import { ActorName, BranchPath } from "./model.ts"
import {
  Counterexample,
  ExpansionNode,
  GuestCounterexample,
  GuestSpineData,
  GuestTreeNode,
  PrefixStats,
  SpineData,
  TreeNode,
} from "./trace.ts"

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const TruncationReason = Schema.Literals(["maxBranches", "maxAsyncBranches", "maxDepth", "maxCounterexamples"])

export type TruncationReason = typeof TruncationReason.Type

const VmCounterDefaultingToZero = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(0))
)

const Bounds = Schema.Array(
  Schema.Struct({
    name: TruncationReason,
    limit: Schema.Int,
    raiseWith: Schema.String,
  })
)

const searchCounters = {
  dedupPruned: VmCounterDefaultingToZero,
  statesVisited: VmCounterDefaultingToZero,
  unknownSiteSkips: Schema.optionalKey(Schema.Natural),
  unsafeStateSkips: Schema.optionalKey(Schema.Natural),
  branches: Schema.Int,
  completed: Schema.Int,
  assumptionsPruned: Schema.Int,
  scheduleForks: Schema.Int,
  choiceForks: Schema.Int,
  maxDepthReached: Schema.Int,
  continuationsCaptured: VmCounterDefaultingToZero,
  continuationsResumed: VmCounterDefaultingToZero,
  worldsForked: VmCounterDefaultingToZero,
}

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const CheckMetrics = Schema.Struct({
  ...searchCounters,
  elapsedMs: Schema.Finite,
})

export type CheckMetrics = typeof CheckMetrics.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const CheckStatus = Schema.Literals(["PASS", "COUNTEREXAMPLE", "TRUNCATED", "VACUOUS"])

export type CheckStatus = typeof CheckStatus.Type

const OutcomeCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const StatNode = Schema.Struct({
  parentId: Schema.Int,
  decision: Schema.Int,
  pass: OutcomeCount,
  fail: OutcomeCount,
  pruned: OutcomeCount,
  trunc: OutcomeCount,
})

export type StatNode = typeof StatNode.Type

const STAT_COLUMNS = 6

const outcomeColumns = ["pass", "fail", "pruned", "trunc"] as const

const ROOT_PARENT_ID = -1

const ROOT_DECISION = -1

const outcomeExceedingParent = (node: StatNode, parent: StatNode, id: number): Option.Option<string> =>
  Arr.findFirst(outcomeColumns, (column) =>
    node[column] > parent[column]
      ? Option.some(`stat node ${id} counts ${node[column]} ${column}, more than its parent's ${parent[column]}`)
      : Option.none()
  )

const statTreeProblem = (nodes: readonly StatNode[]): string | undefined => {
  const [root, ...descendants] = nodes

  if (root === undefined) {
    return "the stat nodes have no root"
  }

  if (root.parentId !== ROOT_PARENT_ID || root.decision !== ROOT_DECISION) {
    return "stat node 0 must be the root, [-1, -1, ...]"
  }

  const edges = new Set<string>()

  for (const [index, node] of descendants.entries()) {
    const id = index + 1
    const parent = node.parentId >= 0 && node.parentId < id ? nodes[node.parentId] : undefined

    if (parent === undefined) {
      return `stat node ${id} has parent ${node.parentId}, not an earlier node`
    }

    if (node.decision < 0) {
      return `stat node ${id} has a negative decision ${node.decision}`
    }

    const edge = `${node.parentId}:${node.decision}`

    if (edges.has(edge)) {
      return `stat node ${id} repeats decision ${node.decision} under node ${node.parentId}`
    }

    edges.add(edge)
    const excess = outcomeExceedingParent(node, parent, id)

    if (Option.isSome(excess)) {
      return excess.value
    }
  }

  return undefined
}

const StatRow = Schema.Tuple([Schema.Int, Schema.Int, Schema.Int, Schema.Int, Schema.Int, Schema.Int])

const decodeStatRow = SchemaParser.decodeUnknownEffect(StatRow)

const statNodeOfRow = ([
  parentId,
  decision,
  pass,
  fail,
  pruned,
  trunc,
]: typeof StatRow.Type): typeof StatNode.Encoded => ({
  parentId,
  decision,
  pass,
  fail,
  pruned,
  trunc,
})

const statRowOfNode = (node: typeof StatNode.Encoded): typeof StatRow.Type => [
  node.parentId,
  node.decision,
  node.pass,
  node.fail,
  node.pruned,
  node.trunc,
]

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const StatNodes = Schema.Array(Schema.Int)
  .check(
    Schema.makeFilter((flat) =>
      flat.length > 0 && flat.length % STAT_COLUMNS === 0
        ? undefined
        : `expected whole ${STAT_COLUMNS}-column stat rows, got ${flat.length} values`
    )
  )
  .pipe(
    Schema.decodeTo(
      Schema.Array(StatNode).check(Schema.makeFilter(statTreeProblem)),
      SchemaTransformation.transformEffect<readonly (typeof StatNode.Encoded)[], readonly number[]>({
        decode: (flat, options) =>
          Effect.forEach(Arr.chunksOf(flat, STAT_COLUMNS), (row) =>
            decodeStatRow(row, options).pipe(Effect.map(statNodeOfRow))
          ),
        encode: (nodes) => Effect.succeed(nodes.flatMap(statRowOfNode)),
      })
    )
  )

export type StatNodes = typeof StatNodes.Type

const statIdPattern = /^(?:0|[1-9]\d*)$/u

const statFailPathsProblem = (report: {
  readonly stats: readonly StatNode[]
  readonly statFailPaths: Readonly<Record<string, BranchPath>>
}): string | undefined => {
  for (const [key, path] of Object.entries(report.statFailPaths)) {
    const node = statIdPattern.test(key) ? report.stats[Number(key)] : undefined

    if (node === undefined) {
      return `statFailPaths names ${JSON.stringify(key)}, which is not a stat node`
    }

    if (node.fail === 0) {
      return `statFailPaths names stat node ${key}, which has no failures`
    }

    if (path.length === 0 && key !== "0") {
      return `stat node ${key}'s failing path is empty`
    }
  }

  return undefined
}

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const GuestExploreReport = Schema.Struct({
  reasons: Schema.Array(TruncationReason),
  microtaskOrder: Schema.optionalKey(Schema.Literals(["fifo", "adversarial", "mixed"])),
  deterministicFifoRegions: Schema.optionalKey(Schema.Natural),
  bounds: Schema.optionalKey(Bounds),
  actors: Schema.Array(ActorName),
  metrics: Schema.Struct(searchCounters),
  counterexamples: Schema.Array(GuestCounterexample),
  firstPassBranchPath: Schema.NullOr(BranchPath),
  stats: StatNodes,
  statFailPaths: Schema.Record(Schema.String, BranchPath),
  statOverflow: Schema.Boolean,
  treeOverflow: Schema.optionalKey(Schema.Boolean),
  warnings: Schema.optionalKey(Schema.Array(VmDiagnostic)),
  tree: Schema.NullOr(Schema.Array(GuestTreeNode)),
}).check(Schema.makeFilter(statFailPathsProblem))

export type GuestExploreReport = typeof GuestExploreReport.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const CheckResult = Schema.Struct({
  vm: Schema.Literals(["ts", "rust"]),
  status: CheckStatus,
  truncated: Schema.Boolean,
  reasons: Schema.Array(TruncationReason),
  microtaskOrder: Schema.optionalKey(Schema.Literals(["fifo", "adversarial", "mixed"])),
  deterministicFifoRegions: Schema.optionalKey(Schema.Natural),
  bounds: Schema.optionalKey(Bounds),
  actors: Schema.Array(ActorName),
  metrics: CheckMetrics,
  counterexamples: Schema.Array(Counterexample),
  firstPassBranchPath: Schema.NullOr(BranchPath),
  prefixStats: PrefixStats,
  statOverflow: Schema.Boolean,
  treeOverflow: Schema.optionalKey(Schema.Boolean),
  warnings: Schema.optionalKey(Schema.Array(VmDiagnostic)),
  tree: Schema.optionalKey(Schema.Array(TreeNode)),
})

export type CheckResult = typeof CheckResult.Type

const sliceDiagnostics = {
  warnings: Schema.optionalKey(Schema.Array(VmDiagnostic)),
  bounds: Schema.optionalKey(Bounds),
}

export const GuestInspection = Schema.Struct({ data: GuestSpineData, ...sliceDiagnostics })
export const GuestExpansion = Schema.Struct({ nodes: Schema.Array(ExpansionNode), ...sliceDiagnostics })

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const PathInspection = Schema.Struct({
  branchPath: BranchPath,
  data: SpineData,
  elapsedMs: Schema.Finite,
  ...sliceDiagnostics,
})

export type PathInspection = typeof PathInspection.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const PrefixExpansion = Schema.Struct({
  prefix: BranchPath,
  nodes: Schema.Array(ExpansionNode),
  elapsedMs: Schema.Finite,
  ...sliceDiagnostics,
})

export type PrefixExpansion = typeof PrefixExpansion.Type

// oxlint-disable-next-line eslint/no-redeclare -- an Effect schema and the type it decodes to share one public name
export const ProbeResult = Schema.Struct({
  prefix: BranchPath,
  status: CheckStatus,
  truncated: Schema.Boolean,
  reasons: Schema.Array(TruncationReason),
  microtaskOrder: Schema.optionalKey(Schema.Literals(["fifo", "adversarial", "mixed"])),
  deterministicFifoRegions: Schema.optionalKey(Schema.Natural),
  bounds: Schema.optionalKey(Bounds),
  counterexamples: Schema.Array(Counterexample),
  firstPassBranchPath: Schema.NullOr(BranchPath),
  prefixStats: PrefixStats,
  statOverflow: Schema.Boolean,
  warnings: Schema.optionalKey(Schema.Array(VmDiagnostic)),
  metrics: CheckMetrics,
})

export type ProbeResult = typeof ProbeResult.Type
