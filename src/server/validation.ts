import type { ZodError } from "zod";
import type { FieldErrors } from "./errors";

/** First message per field path, for display next to the field. */
export function fieldErrorsFrom(error: ZodError): FieldErrors {
  const out: FieldErrors = {};
  for (const issue of error.issues) {
    const key = issue.path.join(".") || "_form";
    out[key] ??= issue.message;
  }
  return out;
}
