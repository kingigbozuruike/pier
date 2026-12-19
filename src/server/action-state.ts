import { AppError, type FieldErrors } from "./errors";

/** Result shape returned by server actions to forms. */
export interface ActionState {
  ok: boolean;
  message?: string;
  fieldErrors?: FieldErrors;
  /** True when the record changed underneath the form (stale revision). */
  conflict?: boolean;
  /** Submitted text values, so a rejected form can be re-shown as entered. */
  values?: Record<string, string>;
  /** Read-only evidence a step returns to the next confirmation (for example an inspected body and digest). */
  data?: Record<string, string>;
}

export function textValues(formData: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of formData.entries()) {
    if (typeof value === "string" && !key.startsWith("$")) out[key] = value;
  }
  return out;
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
