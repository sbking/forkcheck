import { execFileSync, execSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

import manifest from "../package.json" with { type: "json" }

const target = `${process.platform}-${process.arch}`
if (process.argv[2] && process.argv[2] !== target) {
  throw new Error(`Expected a native ${process.argv[2]} builder, got ${target}`)
}
const name = `@forkcheck/runner-${target}`
const version = Object.entries(manifest.optionalDependencies).find(([pkg]) => pkg === name)?.[1]
if (!version) throw new Error(`Unsupported native runner platform ${target}`)

if (version !== manifest.version) throw new Error(`${name} and forkcheck must have the same version`)

// A static musl build runs on any Linux. A glibc build needs a system at least as new as the one that built it.
const linuxTargets = new Map([
  ["linux-arm64", "aarch64-unknown-linux-musl"],
  ["linux-x64", "x86_64-unknown-linux-musl"],
])
const triple = linuxTargets.get(target)
const release = resolve("rust-runner/target", triple ?? "", "release")
const cwd = join(release, "npm", target)
const binary = `forkcheck-rust-runner${process.platform === "win32" ? ".exe" : ""}`
const files = [`bin/${binary}`, "LICENSE"]

const inRunner = { cwd: "rust-runner", stdio: "inherit" } as const
if (triple) execFileSync("rustup", ["target", "add", triple], inRunner)
execFileSync("cargo", ["build", "--release", "--locked", ...(triple ? ["--target", triple] : [])], inRunner)
mkdirSync(join(cwd, "bin"), { recursive: true })
copyFileSync(join(release, binary), join(cwd, "bin", binary))
if (process.platform !== "win32") chmodSync(join(cwd, "bin", binary), 0o755)
copyFileSync("LICENSE", join(cwd, "LICENSE"))
writeFileSync(
  join(cwd, "package.json"),
  JSON.stringify(
    {
      name,
      version,
      files,
      os: [process.platform],
      cpu: [process.arch],
      license: manifest.license,
      repository: manifest.repository,
    },
    null,
    2
  )
)
// npm is a .cmd shim on Windows. Run a constant command through the platform shell.
execSync("npm pack", { cwd, stdio: "inherit" })
const archive = `forkcheck-runner-${target}-${version}.tgz`
renameSync(join(cwd, archive), resolve(archive))
