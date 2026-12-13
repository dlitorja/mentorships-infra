import type { Metadata } from "next";
import { Inter } from "next/font/google";

export const dynamic = "force-dynamic";
import { ClerkProvider } from "@clerk/nextjs";
import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { Toaster } from "sonner";
import { Header } from "@/components/navigation/header";
import { HeaderErrorBoundary } from "@/components/navigation/header-error-boundary";
import { QueryProvider } from "@/lib/providers/query-provider";
import ConvexClientProvider from "@/components/convex-client-provider";
import { PostHogProvider } from "@/components/posthog/posthog-provider";
import "./globals.css";

const inter = Inter({ subsets: ["latin"] });

/**
 * Umami pageview analytics for the platform app.
 *
 * The script is served from the self-hosted Umami instance and is
 * deliberately a plain deferred script (not next/script) so the tag
 * matches the documented install snippet exactly. The website id is the
 * public "Mentorships Platform" site id, not a secret.
 */
function UmamiAnalytics() {
  return (
    <script
      defer
      src="https://analytics.huckleberry.art/script.js"
      data-website-id="61e37df7-e540-44ad-a6d8-3a586f171611"
    />
  );
}

// Placeholder key used for build-time only (excluded from validation)
const BUILD_TIME_PLACEHOLDER_KEY = "pk_test_placeholder_for_build_time_only";

export const metadata: Metadata = {
  title: "Huckleberry Art Mentorships | 1-on-1 & Group Art Mentorship",
  description:
    "Connect with world-class art instructors from gaming, TV, film, and independent studios. Personalized 1-on-1 and group mentorship experiences to help you achieve your artistic goals.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const clerkPublishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  const hasValidClerkKey = Boolean(
    clerkPublishableKey &&
    clerkPublishableKey !== BUILD_TIME_PLACEHOLDER_KEY &&
    clerkPublishableKey.startsWith("pk_")
  );

  // Restore May 11–13 behavior: allow optional domainUrl; do not override script URL/version
  const domainUrl = process.env.NEXT_PUBLIC_CLERK_DOMAIN_URL || undefined;

  const isBuildTime = !clerkPublishableKey || clerkPublishableKey === BUILD_TIME_PLACEHOLDER_KEY;

  if (isBuildTime) {
    return (
      <html lang="en" className="bg-background dark">
        <head>
          <UmamiAnalytics />
        </head>
        <body className={`${inter.className} antialiased bg-background text-foreground`}>
          <ConvexClientProvider skipClerk={true}>
            <QueryProvider>
              <HeaderErrorBoundary>
                <Header hasClerk={hasValidClerkKey} />
              </HeaderErrorBoundary>
              {children}
              <Toaster />
              <Analytics />
              <SpeedInsights />
            </QueryProvider>
          </ConvexClientProvider>
        </body>
      </html>
    );
  }

  return (
    <html lang="en" className="bg-background dark">
      <head>
        <UmamiAnalytics />
      </head>
      <body className={`${inter.className} antialiased bg-background text-foreground`}>
        <ClerkProvider
          publishableKey={clerkPublishableKey}
          {...(domainUrl && { domainUrl })}
        >
          <PostHogProvider>
            <ConvexClientProvider>
              <QueryProvider>
                <HeaderErrorBoundary>
                  <Header hasClerk={hasValidClerkKey} />
                </HeaderErrorBoundary>
                {children}
                <Toaster />
                <Analytics />
                <SpeedInsights />
              </QueryProvider>
            </ConvexClientProvider>
          </PostHogProvider>
        </ClerkProvider>
      </body>
    </html>
  );
}
