import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { DRIVE_BASE_PATH } from "@/lib/drive-urls";

/**
 * Route matchers run against the basePath-stripped pathname (Next.js removes
 * `basePath` from `request.nextUrl.pathname`), so these stay unprefixed.
 *
 * `"/"` is the basePath root (`/drive`). It must be matched explicitly:
 * Next's generated matcher regex only covers `/drive/<segment>` for the
 * catch-all entry below.
 */
const isPublicRoute = createRouteMatcher([
  "/",
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/manifest.webmanifest",
  "/api/webhooks/clerk(.*)",
]);

export default clerkMiddleware(
  async (auth, request) => {
    if (!isPublicRoute(request)) {
      await auth.protect();
    }
  },
  (request) => ({
    // Server-side redirects (auth.protect) do not run through the Next router,
    // so they need the basePath spelled out. Client navigation strips it again
    // before calling router.push, which keeps these idempotent.
    signInUrl: new URL(`${DRIVE_BASE_PATH}/sign-in`, request.url).toString(),
    signUpUrl: new URL(`${DRIVE_BASE_PATH}/sign-up`, request.url).toString(),
  })
);

export const config = {
  matcher: [
    "/",
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip)).*)",
    "/(api|trpc)(.*)",
    "/__clerk/(.*)",
  ],
};
