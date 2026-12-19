import type { MissingModelExportError } from "./missing-model-export-error.ts"
import type { ModelSyntaxError } from "./model-syntax-error.ts"
import type { UnsupportedImportError } from "./unsupported-import-error.ts"
import type { VmBudgetExceededError } from "./vm-budget-exceeded-error.ts"
import type { VmExecutionError } from "./vm-execution-error.ts"

export type ModelCompileError = ModelSyntaxError | UnsupportedImportError | MissingModelExportError

export type VmError = VmExecutionError | VmBudgetExceededError
