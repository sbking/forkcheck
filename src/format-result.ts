import { absurd, Match } from "effect"

import type { CheckResult } from "./domain/result.ts"
import type { Counterexample, SnapshotDiff, TraceEvent } from "./domain/trace.ts"

const banner = (result: CheckResult): string =>
  Match.value(result.status).pipe(
    Match.when("PASS", () => "PASS (all modeled branches explored)"),
    Match.when("COUNTEREXAMPLE", () => `COUNTEREXAMPLE FOUND (${result.counterexamples[0]?.depth ?? 0} decisions)`),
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
        event.jobLocations?.flatMap((location, index) =>
          location === null
            ? []
            : [
                `       job ${event.jobIndices?.[index] ?? event.schedule[index] ?? 0} at ${location.file ?? "model.ts"}:${location.line}:${location.column + 1}`,
              ]
        ) ?? []
      return [`     ↳ async schedule [${event.schedule.join(",")}] → ${event.value}${line}`, ...jobs]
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
  const lines = [`assertion failed: ${failure.message}`]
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
      `branches: ${metrics.branches}`,
      `completed: ${metrics.completed}`,
      `schedule forks: ${metrics.scheduleForks}`,
      `fault/choice forks: ${metrics.choiceForks}`,
      ...(metrics.statesVisited > 0
        ? [`states visited: ${metrics.statesVisited}`, `duplicates pruned: ${metrics.dedupPruned}`]
        : []),
      `elapsed ms: ${metrics.elapsedMs}`,
    ].join(" | "),
  ]

  const bound = result.bounds?.length
    ? result.bounds.map(({ name, limit, raiseWith }) => `Bound reached: ${name}=${limit} (raise with ${raiseWith})`)
    : result.truncated
      ? [`Bound reached: ${result.reasons.join(", ")}`]
      : []
  const failures = result.counterexamples.flatMap((failure) => counterexampleLines(failure, replayCommand))

  return [...summary, ...bound, ...failures].join("\n")
}
