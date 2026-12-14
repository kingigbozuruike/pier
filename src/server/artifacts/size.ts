const BYTES_PER_MB = 1024 * 1024;

export const TAKEOFF_MAX_BYTES = 2 * BYTES_PER_MB;

export function fileSizeError(bytes: number, maxBytes: number): string | undefined {
  if (bytes > maxBytes) {
    return `The file is larger than the ${Math.round(maxBytes / BYTES_PER_MB)} MB limit`;
  }
}
