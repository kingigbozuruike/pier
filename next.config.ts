import type { NextConfig } from "next";

// Extra hostnames allowed to reach the dev server and submit forms, e.g. a
// remote-development tunnel. Comma-separated; empty by default.
const devOrigins = (process.env.PIER_DEV_ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  poweredByHeader: false,
  agentRules: false,
  serverExternalPackages: ["pg", "pdfjs-dist"],
  allowedDevOrigins: devOrigins,
  // The floating Next badge covers real UI in design screenshots; it is a dev-only affordance.
  devIndicators: false,
  experimental: {
    agentUpgrade: false,
    // Eight documents of 10 MB each plus the form fields: the upload bound the form states,
      // so an oversized set reaches Pier's own field errors instead of a framework rejection.
      serverActions: { bodySizeLimit: "90mb", allowedOrigins: devOrigins },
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
