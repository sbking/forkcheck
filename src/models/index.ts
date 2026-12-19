import type { Option } from "effect"
import { Array as Arr } from "effect"

import type { Scenario, ScenarioVariant, Variant } from "../domain/model.ts"
import { bankTransfer } from "./bank-transfer.ts"
import { cacheStampede } from "./cache-stampede.ts"
import { childCancel } from "./child-cancel.ts"
import { fencingLock } from "./fencing-lock.ts"
import { optimisticUi } from "./optimistic-ui.ts"
import { outboxRelay } from "./outbox-relay.ts"
import { tokenRefresh } from "./token-refresh.ts"
import { webhookSaga } from "./webhook-saga.ts"

export const scenarios: readonly Scenario[] = [
  fencingLock,
  tokenRefresh,
  optimisticUi,
  cacheStampede,
  webhookSaga,
  outboxRelay,
  childCancel,
  bankTransfer,
]

export const findScenario = (id: string): Option.Option<Scenario> =>
  Arr.findFirst(scenarios, (scenario) => scenario.meta.id === id)

export const variantOf = (scenario: Scenario, variant: Variant): ScenarioVariant =>
  variant === "buggy" ? scenario.buggy : scenario.fixed

export { defineScenario, diffVariants } from "./scenario.ts"
