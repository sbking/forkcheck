import * as NodeServices from "@effect/platform-node/NodeServices"
import { Layer } from "effect"

import { ForkScriptVm } from "./runtime/forkscript-vm.ts"
import { TypeScriptStripper } from "./runtime/typescript-stripper.ts"
import { ForkCheckEngine } from "./services/fork-check-engine.ts"
import { RustRunner } from "./services/rust-runner.ts"

export const ForkCheckNodeLayer = ForkCheckEngine.layer.pipe(
  Layer.provide(Layer.mergeAll(TypeScriptStripper.layer, ForkScriptVm.layer, RustRunner.layer)),
  Layer.provideMerge(NodeServices.layer)
)
