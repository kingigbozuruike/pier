import type { NextConfig } from "next";
import { SERVER_ACTION_BODY_LIMIT } from "./src/server/artifacts/size";

// Extra hostnames allowed to reach the dev server and submit forms, e.g. a
// remote-development tunnel. Comma-separated; empty by default.
const devOrigins = (process.env.PIER_DEV_ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  poweredByHeader: false,
  agentRules: false,
  serverExternalPackages: ["pg"],
  allowedDevOrigins: devOrigins,
  experimental: {
    agentUpgrade: false,
    proxyClientMaxBodySize: SERVER_ACTION_BODY_LIMIT,
    serverActions: { bodySizeLimit: SERVER_ACTION_BODY_LIMIT, allowedOrigins: devOrigins },
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
