import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import manifest from "../package.json" with { type: "json" }

const dir = mkdtempSync(join(tmpdir(), "forkcheck-consumer-"))
const file = (name: string) => join(dir, name)
const read = (name: string) => readFileSync(file(name), "utf8")
const write = (name: string, contents: string) => writeFileSync(file(name), contents)
const bin = file("node_modules/.bin/forkcheck")

function cli(status: number, ...args: string[]): string {
  const result = spawnSync(bin, args, {
    cwd: dir,
    env: { ...process.env, NO_COLOR: "1" },
    encoding: "utf8",
    timeout: 30_000,
  })
  if (result.error) throw result.error
  assert.equal(result.status, status, `forkcheck ${args.join(" ")}\n${result.stderr}\n${result.stdout}`)
  if (status === 3) return result.stderr
  assert.match(result.stderr, /^(?:Rust runner unavailable\. Using the TypeScript VM\.\n)?$/u)
  return result.stdout
}

try {
  const supplied = process.argv[2]
  const runner = process.argv[3]
  if (!supplied) execFileSync("pnpm", ["pack", "--pack-destination", dir], { stdio: "inherit" })
  const archive = supplied ? resolve(supplied) : file(`forkcheck-${manifest.version}.tgz`)

  write("package.json", JSON.stringify({ private: true, type: "module" }))
  execFileSync(
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      archive,
      // Keep the fallback test independent of any runners already on npm.
      ...(runner ? [resolve(runner)] : ["--omit=optional"]),
    ],
    {
      cwd: dir,
      stdio: "inherit",
    }
  )
  assert.equal(lstatSync(file("node_modules/forkcheck")).isSymbolicLink(), false)
  const packed = JSON.parse(read("node_modules/forkcheck/package.json")) as typeof manifest
  assert.equal(packed.version, manifest.version)
  assert.equal(packed.devDependencies.forkscript, manifest.devDependencies.forkscript)
  assert.ok(!JSON.stringify(packed).includes("file:"))
  assert.equal(existsSync(file("node_modules/forkscript")), false)
  const target = `${process.platform}-${process.arch}`
  assert.equal(existsSync(file(`node_modules/@forkcheck/runner-${target}`)), Boolean(runner))
  assert.equal(statSync(bin).mode & 0o777, 0o755)
  assert.ok(read("node_modules/forkcheck/dist/cli.js").startsWith("#!/usr/bin/env node\n"))
  const notices = read("node_modules/forkcheck/dist/THIRD-PARTY-NOTICES.txt")
  for (const name of ["forkscript", "@effect/platform-node", "@effect/platform-node-shared"]) {
    assert.ok(notices.includes(name))
  }

  assert.match(cli(0, "--help"), /scenario/u)
  assert.ok(cli(0, "--version").includes(manifest.version))
  assert.match(cli(0, "list"), /fencing-lock/u)
  const scenario = ["scenario", "fencing-lock"]
  if (runner) {
    assert.match(cli(0, ...scenario, "--variant", "fixed", "--vm", "rust"), /PASS/u)
    assert.match(cli(3, ...scenario, "--max-live-objects", "2000"), /maxLiveObjects=2000/u)
  }
  write(
    "promises.ts",
    `export default c => {
    c.exploreAsync(async () => {
      const first = await Promise.race([Promise.resolve(1), Promise.resolve(2)])
      return [first, Date.now(), new Date().getTime(), Math.random()]
    }, ([first, now, date, draw]) =>
      first === 1 && now === -123 && date === now && draw === 0.7415648787718233 ? null : "unexpected VM")
  }`
  )
  for (const vm of runner ? ["ts", "rust"] : ["ts"]) {
    assert.match(cli(0, "promises.ts", "--vm", vm, "--seed", "42", "--now-ms=-123"), /PASS/u)
    const failed = cli(1, "promises.ts", "--vm", vm, "--seed", "42", "--now-ms=0")
    assert.match(failed, /--seed 42 --now-ms=0 --microtask-order fifo --replay 0,0/u)
    assert.match(failed, /promises\.ts:3:/u)
  }
  const failure = cli(1, ...scenario)
  const decisions = /--replay ([\d,]+)/u.exec(failure)?.[1]
  assert.ok(decisions, failure)
  const replay = cli(1, ...scenario, "--replay", decisions)
  assert.match(replay, /branches: 1 \|/u)
  for (const output of [failure, replay]) assert.match(output, /Storage accepted stale token 1 after fence 2/u)
  assert.match(cli(0, ...scenario, "--variant", "fixed"), /PASS/u)
  assert.match(cli(2, ...scenario, "--max-branches", "1"), /maxBranches/u)

  const guide = readFileSync(new URL("../skills/forkcheck/SKILL.md", import.meta.url), "utf8")
  assert.equal(cli(0, "guide"), guide)
  assert.equal(read("node_modules/forkcheck/skills/forkcheck/SKILL.md"), guide)
  cli(0, "init", "--skill")
  assert.equal(read(".agents/skills/forkcheck/SKILL.md"), guide)
  assert.match(cli(1, "example.forkcheck.ts"), /One increment was lost/u)

  write("model.ts", 'import { credit } from "./bank.js"\nexport default m => m.assert(credit(1) === 2, "bad credit")')
  write("bank.ts", "export function credit(n: number) { return n + 1 }")
  assert.match(cli(0, "model.ts"), /PASS/u)
  write("bank.ts", 'import "node:fs"\nexport function credit(n: number) { return n + 1 }')
  assert.match(cli(3, "model.ts"), /bank\.ts:1:1 +UnsupportedImportError/u)
  write("bank.ts", 'import "./model.ts"\nexport function credit(n: number) { return n + 1 }')
  assert.match(cli(0, "model.ts"), /PASS/u)
  write("bank.ts", "export function credit(n: number) {\n  const x: number = ;\n}")
  assert.match(cli(3, "model.ts"), /bank\.ts:2:21 +ModelSyntaxError/u)

  copyFileSync(new URL("../test/packed/consumer.ts", import.meta.url), file("consumer.ts"))
  const opts = { cwd: dir, stdio: "inherit" } as const
  execFileSync(
    // TypeScript itself uses optional platform packages. Run the pinned compiler
    // from the build checkout against the isolated consumer's declarations.
    resolve("node_modules/.bin/tsc"),
    [
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "false",
      "--module",
      "nodenext",
      "--target",
      "es2023",
      "consumer.ts",
      "example.forkcheck.ts",
    ],
    opts
  )
  execFileSync(process.execPath, ["consumer.ts"], opts)
  console.log(
    `Packed CLI, declarations and library checks passed on ${process.version} (${statSync(archive).size} bytes)`
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
