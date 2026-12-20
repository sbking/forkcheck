import { bankTransferBuggySource, bankTransferFixedSource } from "../guest/search.guest.bundle.ts"
import { defineScenario } from "./scenario.ts"

export const bankTransfer = defineScenario({
  id: "bank-transfer",
  name: "Async Bank Transfer",
  blurb:
    "Real async/await read-modify-write race: transfer() reads checking, awaits, and writes back while deposit() adds +20.",
  buggy: {
    summary: "transfer() and deposit() interleave across await.",
    source: bankTransferBuggySource,
  },
  fixed: {
    summary: "Read the current balance after approval, just before writing.",
    source: bankTransferFixedSource,
  },
})
