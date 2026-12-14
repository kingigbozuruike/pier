export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Fail at boot, not on first request, if deployed mode is paired with
    // local-only adapters or required configuration is missing.
    const { getConfig } = await import("./server/config");
    getConfig();
  }
}
