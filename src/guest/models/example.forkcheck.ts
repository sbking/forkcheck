import type { CheckAPI } from "forkcheck"

export default function model(check: CheckAPI) {
  let count = 0
  check.watch(() => ({ count }))

  for (const name of ["left", "right"]) {
    check.spawn(name, () => {
      const before = count
      check.yield("read counter", { before })
      count = before + 1
      check.step("wrote counter")
    })
  }

  check.join()
  check.assert(count === 2, "One increment was lost")
}
