import { withDriveBasePath } from "./drive-urls";

/**
 * ClerkProvider props for the `/drive` zone.
 *
 * Clerk uses these paths for its own route matching and for `window.history`
 * navigation, neither of which applies Next's `basePath`, so every value must
 * include `/drive`. The sign-in page also gives `<SignIn>` this exact path:
 * Next's `usePathname()` strips the basePath, and without the explicit path
 * Clerk believes it is not mounted on the sign-in route and renders nothing.
 */
export const driveClerkProviderProps = {
  signInUrl: withDriveBasePath("/sign-in"),
  signUpUrl: withDriveBasePath("/sign-up"),
  signInFallbackRedirectUrl: withDriveBasePath("/dashboard"),
  signUpFallbackRedirectUrl: withDriveBasePath("/dashboard"),
} as const;
