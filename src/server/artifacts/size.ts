const BYTES_PER_MB = 1024 * 1024;

const fileSizeLimitMessage = (maxBytes: number) =>
  `The file is larger than the ${Math.round(maxBytes / BYTES_PER_MB)} MB limit`;

export const TAKEOFF_MAX_BYTES = 2 * BYTES_PER_MB;
export const TAKEOFF_SIZE_ERROR = fileSizeLimitMessage(TAKEOFF_MAX_BYTES);
export const SERVER_ACTION_BODY_LIMIT = 12 * BYTES_PER_MB;
export const TAKEOFF_ERROR_PARAM = "takeoffError";
export const TAKEOFF_TOO_LARGE = "too-large";

export function fileSizeError(bytes: number, maxBytes: number): string | undefined {
  if (bytes > maxBytes) return fileSizeLimitMessage(maxBytes);
}
