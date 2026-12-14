import { AppError, type FieldErrors } from "./errors";

/** Result shape returned by server actions to forms. */
export interface ActionState {
  ok: boolean;
  message?: string;
  fieldErrors?: FieldErrors;
  /** True when the record changed underneath the form (stale revision). */
  conflict?: boolean;
}

export const INITIAL_ACTION_STATE: ActionState = { ok: false };

/** Maps expected domain errors to form state; unexpected errors still throw. */
export function toActionState(error: unknown): ActionState {
  if (error instanceof AppError) {
    return {
      ok: false,
      message: error.message,
      fieldErrors: error.fieldErrors,
      conflict: error.code === "conflict",
    };
  }
  throw error;
}
