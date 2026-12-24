import { absurd, Match } from "effect"

import type { CheckResult } from "./domain/result.ts"
import type { Counterexample, SnapshotDiff, TraceEvent } from "./domain/trace.ts"

const banner = (result: CheckResult): string =>
  Match.value(result.status).pipe(
    Match.when("PASS", () => "PASS (all modeled branches explored)"),
    Match.when("COUNTEREXAMPLE", () => {
      const trace = result.counterexamples[0]?.trace ?? []
      const count = trace.reduce((total, event) => {
        if (event.kind === "async") return total + event.schedule.length
        return event.kind === "choice" || event.kind === "schedule" ? total + 1 : total
      }, 0)
      return `COUNTEREXAMPLE FOUND (${count} ${count === 1 ? "decision" : "decisions"})`
    }),
    Match.when(
      "VACUOUS",
      () => "VACUOUS (all branches pruned, no completions). Check assumptions or use --allow-vacuous."
    ),
    Match.when("TRUNCATED", () => "TRUNCATED (budget reached)"),
    Match.exhaustive
  )

const snapshotLines = (snapshot: SnapshotDiff | undefined): string[] =>
  snapshot?.diffs.map((diff) => `     ${diff}`) ?? []

const localsLines = (event: TraceEvent): string[] =>
  (event.frames ?? []).flatMap((frame) => {
    if (frame.locals === undefined || frame.locals.length === 0) {
      return []
    }

    const own = event.kind === "step" && frame.actor === event.actor

    if (!own && frame.status !== "running" && event.kind !== "assert") {
      return []
    }

    const prefix = own ? "" : `[${frame.actor}] `

    return [`     ${prefix}locals: ${frame.locals.map(({ name, value }) => `${name}=${value}`).join(", ")}`]
  })

const traceEventLines = (event: TraceEvent, stepNumber: number): string[] => {
  const line = event.line === undefined ? "" : ` (line ${event.line})`

  switch (event.kind) {
    case "step": {
      const locals = localsLines(event)

      const detail =
        event.detail === undefined || (event.fromYield === true && locals.length > 0) ? "" : ` (${event.detail})`

      return [
        `  ${stepNumber}. [${event.actor}] ${event.event}${line}${detail}`,
        ...locals,
        ...snapshotLines(event.snapshot),
      ]
    }

    case "choice": {
      return [`     ↳ branch: ${event.label} = ${event.value}${line}`]
    }

    case "schedule": {
      return [`     ↳ scheduler ran [${event.actor}] (ready: ${event.readyActors.join(", ")})`]
    }

    case "async": {
      const jobs =
        event.jobLocations?.flatMap((location, index) => {
          const task = event.taskLabels?.[index]
          if (task) return [`       I/O arrived · ${task}`]
          if (!location) return []
          const label =
            event.microtaskOrder === "fifo" ? "" : `job ${event.jobIndices?.[index] ?? event.schedule[index] ?? 0} `
          return [`       ${label}at ${location.file ?? "model.ts"}:${location.line}:${location.column + 1}`]
        }) ?? []
      const mode = event.microtaskOrder === "adversarial" ? " [adversarial]" : ""
      const outcome = event.rejected ? `rejected ${event.value}` : event.value
      return [`     ↳ async${mode} schedule [${event.schedule.join(",")}] → ${outcome}${line}`, ...jobs]
    }

    case "assert": {
      return [`  ✗ ${event.message}${line}`, ...localsLines(event), ...snapshotLines(event.snapshot)]
    }

    default: {
      return absurd(event)
    }
  }
}

const counterexampleLines = (failure: Counterexample, replayCommand?: (decisions: string) => string): string[] => {
  const location = failure.modelLocation
  const at = location ? ` at ${location.file ?? "model.ts"}:${location.line}:${location.column + 1}` : ""
  const lines = [failure.exception ? failure.message + at : `assertion failed: ${failure.message}`]
  let stepNumber = 0

  for (const event of failure.trace) {
    if (event.kind === "step") {
      stepNumber += 1
    }

    lines.push(...traceEventLines(event, stepNumber))
  }

  const decisions = failure.decisions.join(",")
  lines.push(replayCommand === undefined ? `Decisions: [${decisions}]` : `Replay: ${replayCommand(decisions)}`)

  return lines
}

export const formatResult = (result: CheckResult, replayCommand?: (decisions: string) => string): string => {
  const { metrics } = result

  const summary = [
    banner(result),
    [
      `VM: ${result.vm}`,
      ...(result.microtaskOrder ? [`microtasks: ${result.microtaskOrder}`] : []),
      ...(metrics.assumptionsPruned ? [`assumptions pruned: ${metrics.assumptionsPruned}`] : []),
      `branches: ${metrics.branches}`,
      result.status === "PASS" && metrics.completed === 0 && metrics.dedupPruned > 0
        ? "completed: 0 (all paths closed by revisits)"
        : `completed: ${metrics.completed}`,
      `schedule forks: ${metrics.scheduleForks}`,
      `fault/choice forks: ${metrics.choiceForks}`,
      ...(metrics.statesVisited > 0
        ? [`states visited: ${metrics.statesVisited}`, `duplicates pruned: ${metrics.dedupPruned}`]
        : []),
      `elapsed ms: ${metrics.elapsedMs}`,
    ].join(" | "),
  ]

  const remedies = new Map<string, string[]>()
  for (const { name, limit, raiseWith } of result.bounds ?? []) {
    const group = remedies.get(raiseWith) ?? []
    group.push(`${name}=${limit}`)
    remedies.set(raiseWith, group)
  }
  const bound = Array.from(remedies, ([flag, limits]) => `Bound reached: ${limits.join(", ")} (raise with ${flag})`)
  if (result.truncated && bound.length === 0) bound.push(`Bound reached: ${result.reasons.join(", ")}`)
  if (
    result.reasons.includes("maxDepth") &&
    metrics.statesVisited === 0 &&
    !metrics.unknownSiteSkips &&
    !metrics.unsafeStateSkips
  )
    bound.push("For cycles, use check.stateKey(() => state) with every value that affects future behavior.")
  if (result.deterministicFifoRegions) {
    bound.push(
      "FIFO ran 1 schedule per region with competing microtasks. Model arrivals with check.io or stress job order with --microtask-order adversarial."
    )
  }
  if (metrics.unknownSiteSkips) {
    bound.push(
      `Skipped ${metrics.unknownSiteSkips} stateKey ${metrics.unknownSiteSkips === 1 ? "visit" : "visits"} because a source position was unknown. Call methods directly on the model parameter.`
    )
  }
  if (metrics.unsafeStateSkips) {
    bound.push(
      `Skipped ${metrics.unsafeStateSkips} stateKey ${metrics.unsafeStateSkips === 1 ? "visit" : "visits"} where the key could miss pending work or opaque data.`
    )
  }
  if (result.treeOverflow) bound.push(`Recorded tree incomplete. Reached maxTreeNodes=${result.tree?.length}.`)
  for (const warning of result.warnings ?? []) {
    const at = warning.location
    const repetitions = warning.count ? ` (${warning.count} occurrences)` : ""
    bound.push(
      `Warning${at ? ` at ${at.file ?? "model.ts"}:${at.line}:${at.column + 1}` : ""}: ${warning.message.split("\n    at ")[0]}${repetitions}`
    )
  }
  const failures = result.counterexamples.flatMap((failure) => counterexampleLines(failure, replayCommand))

  return [...summary, ...bound, ...failures].join("\n")
}
