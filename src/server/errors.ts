export type AppErrorCode = "not_found" | "forbidden" | "conflict" | "validation" | "unauthenticated";

export type FieldErrors = Record<string, string>;

export class AppError extends Error {
  constructor(
    public readonly code: AppErrorCode,
    message: string,
    public readonly fieldErrors: FieldErrors = {},
  ) {
    super(message);
    this.name = "AppError";
  }
}

/** Records in another org or project are reported as missing, not forbidden. */
export const notFound = (what = "Record") => new AppError("not_found", `${what} not found`);
export const conflict = (message: string) => new AppError("conflict", message);
export const invalid = (message: string, fieldErrors: FieldErrors = {}) =>
  new AppError("validation", message, fieldErrors);

/** Stale optimistic-lock version: someone changed the record since it was loaded. */
export const stale = (what: string) =>
  conflict(`${what} changed since you opened it. Reload and try again.`);
