/**
 * Instructors currently offering a free introductory mentorship session.
 *
 * This is intentionally a small, explicit list: the free-mentorship flow
 * was never modelled on the `instructors` table (there is no Convex flag
 * for it), so keeping slugs here avoids re-introducing a frozen copy of
 * the whole roster. Update this list when the offer changes.
 */
export const FREE_MENTORSHIP_SLUGS = ["neil-gray"] as const;

export function offersFreeMentorship(
  slug: string | null | undefined
): boolean {
  return (
    typeof slug === "string" &&
    (FREE_MENTORSHIP_SLUGS as readonly string[]).includes(slug)
  );
}
