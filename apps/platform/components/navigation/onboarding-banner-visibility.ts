/**
 * Paths where the global "Finish onboarding" soft-gate banner must not
 * render.
 *
 * - `/onboarding`: the student is already inside the funnel; the banner's CTA
 *   would link back to the page they are answering.
 * - `/dashboard`: `DashboardContent` renders its own welcome card for the same
 *   gate, so the global banner duplicates it (HUC-199).
 * - `/instructors`: the roster is a browse surface; the onboarding nudge does
 *   not belong there (HUC-199).
 *
 * Every other protected path keeps the banner.
 */
const SUPPRESSED_PREFIXES = ["/onboarding", "/dashboard", "/instructors"] as const;

export function shouldShowOnboardingBanner(
  currentPath?: string | null
): boolean {
  if (!currentPath) return true;

  const path =
    currentPath.split(/[?#]/, 1)[0].replace(/\/+$/, "") || "/";

  return !SUPPRESSED_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  );
}
