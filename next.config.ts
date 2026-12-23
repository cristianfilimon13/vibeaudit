import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  logging: {
    // `next dev` logs each request with its query string. GitHub's redirect to
    // the GitHub App manifest result page carries a one-time code that still
    // works when the page refuses the request (src/lib/github/app-manifest.ts).
    // Without a session, src/proxy.ts sends that request to /auth/login with the
    // code still in the query and in callbackUrl, so that hop is not logged
    // either.
    incomingRequests: {
      ignore: [
        /^\/settings\/github-app(?:[/?]|$)/,
        /^\/auth\/login\?(?:[^#]*&)?callbackUrl=%2Fsettings%2Fgithub-app(?:%2F|%3F|&|$)/i,
      ],
    },
  },
  async headers() {
    return [
      {
        // Only the app's own pages call the API, from the same origin, so no
        // Access-Control-* header goes out. The responses carry per-user
        // data: neither the browser nor a reverse proxy or CDN may store them.
        source: "/api/(.*)",
        headers: [
          {
            key: "Cache-Control",
            value: "private, no-store",
          },
        ],
      },
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            // Off: proactive DNS for user-rendered repo URLs / external links
            // is a DNS-based covert channel that CSP does not block.
            key: "X-DNS-Prefetch-Control",
            value: "off",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
          {
            // A window of another origin that opens this page, or that this
            // page opens, gets no handle on it. The OAuth and manifest flows
            // use full-page redirects, not popups.
            key: "Cross-Origin-Opener-Policy",
            value: "same-origin",
          },
          {
            // Another site cannot embed a resource of the instance.
            key: "Cross-Origin-Resource-Policy",
            value: "same-origin",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
