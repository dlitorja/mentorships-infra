import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  trailingSlash: false,
  transpilePackages: ["@mentorships/ui", "@mentorships/web"],
  // Instructor profile + portfolio images are served from Convex storage,
  // same as apps/platform. Without these patterns `next/image` refuses the
  // remote URL and the roster renders broken images.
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
  redirects: async () => {
    return [
      { source: "/dashboard/:path*", destination: "/", permanent: true },
      { source: "/calendar/:path*", destination: "/", permanent: true },
      { source: "/sessions/:path*", destination: "/", permanent: true },
      { source: "/settings/:path*", destination: "/", permanent: true },
      { source: "/onboarding/:path*", destination: "/", permanent: true },

      { source: "/instructor/:path*", destination: "/instructors", permanent: true },
      { source: "/checkout/:path*", destination: "/", permanent: true },
      { source: "/waitlist/:path*", destination: "/", permanent: true },
    ];
  },
};

export default nextConfig;
