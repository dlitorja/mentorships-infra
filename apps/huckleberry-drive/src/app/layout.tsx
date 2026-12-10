import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { ClerkProvider } from "@clerk/nextjs";
import { auth } from "@clerk/nextjs/server";
import { fetchAction } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import { LayoutClient } from "@/components/layout-client";
import { withDriveBasePath } from "@/lib/drive-urls";
import "./globals.css";

// Clerk does not apply Next's `basePath` to these paths itself: it uses them
// for its own route matching and for `window.history` navigations, so they must
// include `/drive`. Without the prefix, `<SignIn>` at `/drive/sign-in` does not
// recognise itself as the sign-in route (blank page) and the post-auth fallback
// redirects to origin-root `/dashboard`, which 404s on the zone host.
const CLERK_SIGN_IN_URL = withDriveBasePath("/sign-in");
const CLERK_SIGN_UP_URL = withDriveBasePath("/sign-up");
const CLERK_FALLBACK_REDIRECT_URL = withDriveBasePath("/dashboard");

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Huckleberry Drive",
  description: "Instructor file management portal",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>): Promise<React.ReactElement> {
  const { userId, getToken } = await auth();

  if (!userId) {
    return (
      <ClerkProvider
        signInUrl={CLERK_SIGN_IN_URL}
        signUpUrl={CLERK_SIGN_UP_URL}
        signInFallbackRedirectUrl={CLERK_FALLBACK_REDIRECT_URL}
        signUpFallbackRedirectUrl={CLERK_FALLBACK_REDIRECT_URL}
      >
        <html lang="en">
          <body
            className={`${geistSans.variable} ${geistMono.variable} antialiased`}
          >
            {children}
          </body>
        </html>
      </ClerkProvider>
    );
  }

  let userRole: "instructor" | "admin" | "video_editor" | null = null;
  let userName: string | undefined;
  let layoutError: string | null = null;

  try {
    const token = await getToken({ template: "convex" });
    if (!token) {
      throw new Error("Clerk returned no Convex token — check the 'convex' JWT template exists for this Clerk instance.");
    }
    const dbUser = await fetchAction(api.users.getUserByClerkIdServer, { userId }, { token });

    const rawRole = dbUser?.role;
    userRole =
      rawRole === "instructor" || rawRole === "admin" || rawRole === "video_editor"
        ? rawRole
        : null;
    userName = dbUser?.email;
  } catch (error) {
    const detailed = error instanceof Error ? error.message : String(error);
    console.error("[layout] Failed to resolve user role:", detailed);
    layoutError = "Unable to resolve your role. The detailed error has been logged for support.";
  }

  return (
    <ClerkProvider
      signInUrl={CLERK_SIGN_IN_URL}
      signUpUrl={CLERK_SIGN_UP_URL}
      signInFallbackRedirectUrl={CLERK_FALLBACK_REDIRECT_URL}
      signUpFallbackRedirectUrl={CLERK_FALLBACK_REDIRECT_URL}
    >
      <html lang="en">
        <body
          className={`${geistSans.variable} ${geistMono.variable} antialiased`}
        >
          {layoutError && (
            <div className="fixed top-0 left-0 right-0 z-50 bg-red-900/90 text-red-100 px-4 py-2 text-sm font-medium">
              {layoutError}
            </div>
          )}
          <LayoutClient userRole={userRole} userName={userName}>
            {children}
          </LayoutClient>
        </body>
      </html>
    </ClerkProvider>
  );
}