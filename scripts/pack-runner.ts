import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

import manifest from "../package.json" with { type: "json" }

const target = `${process.platform}-${process.arch}`
const name = `@forkcheck/runner-${target}`
const version = Object.entries(manifest.optionalDependencies).find(([pkg]) => pkg === name)?.[1]
if (!version) throw new Error(`Unsupported native runner platform ${target}`)

const release = resolve("rust-runner/target/release")
const cwd = join(release, "npm", target)
const binary = `forkcheck-rust-runner${process.platform === "win32" ? ".exe" : ""}`
const files = [`bin/${binary}`, "LICENSE"]

execFileSync("cargo", ["build", "--release", "--locked"], { cwd: "rust-runner", stdio: "inherit" })
mkdirSync(join(cwd, "bin"), { recursive: true })
copyFileSync(join(release, binary), join(cwd, "bin", binary))
chmodSync(join(cwd, "bin", binary), 0o755)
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
execFileSync("npm", ["pack", "--pack-destination", process.cwd()], { cwd, stdio: "inherit" })
