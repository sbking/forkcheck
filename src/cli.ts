#!/usr/bin/env node
import manifest from "../package.json" with { type: "json" }
import { runForkCheck } from "./cli-command.ts"

runForkCheck(process.argv.slice(2), manifest.version)
