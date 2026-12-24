#!/usr/bin/env node
import manifest from "../package.json" with { type: "json" }

// Node's own exit code for a crash is 1, which here means that a counterexample was found.
const crash = (error: unknown): void => {
  console.error("ForkCheck stopped unexpectedly:", error)
  process.exit(3)
}

process.on("uncaughtException", crash)
import("./cli-command.ts").then(({ runForkCheck }) => runForkCheck(process.argv.slice(2), manifest.version), crash)
