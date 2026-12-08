import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,

  // Transpile packages from the monorepo
  transpilePackages: ["@mentorships/payments", "@mentorships/ui"],

  // Allow Next.js Image Optimization for Convex Storage URLs
  // Context7 docs: use images.remotePatterns with wildcard subdomains
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.convex.cloud",
        port: "",
        pathname: "/**",
      },
    ],
  },

  // Keep the staging custom environment out of search indexes. Production and
  // previews are untouched: Vercel exposes the custom environment name in
  // VERCEL_TARGET_ENV (VERCEL_ENV stays "preview" for staging).
  async headers() {
    if (process.env.VERCEL_TARGET_ENV !== "staging") {
      return [];
    }
    return [
      {
        source: "/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
    ];
  },
};

export default nextConfig;
