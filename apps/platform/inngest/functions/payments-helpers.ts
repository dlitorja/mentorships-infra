import { Id } from "../../../../convex/_generated/dataModel";
import { resolveClerkClient } from "@/lib/clerk-magic-links";
import { convexServerCall } from "@/lib/convex-server-call";
import { z } from "zod";

export const clerkUserSchema = z.array(
  z.object({
    id: z.string(),
    email_addresses: z.array(
      z.object({
        email_address: z.string(),
      })
    ),
  })
);

export type ClerkUser = z.infer<typeof clerkUserSchema>[number];

export async function getInstructorNameFromClerk(
  instructorId: Id<"instructors">,
  fallbackName: string
): Promise<string> {
  try {
    const instructorName = await convexServerCall<string | null>(
      "/instructors/get-name-by-id",
      { id: instructorId }
    );
    if (!instructorName) {
      return fallbackName;
    }
    return instructorName;
  } catch {
    return fallbackName;
  }
}

export type BuyerRecord = {
  userId: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
};

/**
 * Ensures the Convex `users` row exists for an order's owner.
 *
 * Guest checkout creates the Clerk user before payment, but the Convex upsert
 * was added later (#1085). Orders from before that change have no row, so every
 * Admin surface (orders, workspace owner, members) rendered them as "Unknown"
 * even after fulfilment succeeded. The fulfilment workers run this before the
 * "already paid" early return, so re-running a stuck order repairs the buyer.
 *
 * Never throws: a lookup failure must not block fulfilment.
 */
export async function ensureBuyerRecord(
  userId: string | null | undefined
): Promise<BuyerRecord | null> {
  if (!userId || userId === "guest") return null;

  if (userId.startsWith("email:")) {
    const email = userId.slice("email:".length).trim().toLowerCase();
    if (!email) return null;
    await convexServerCall("/users/create", {
      userId,
      email,
      role: "student",
    }).catch(() => undefined);
    return { userId, email, firstName: null, lastName: null };
  }

  if (!userId.startsWith("user_")) return null;

  try {
    const clerk = await resolveClerkClient();
    const user = await clerk.users.getUser(userId);
    const email =
      (
        user.emailAddresses.find(
          (entry) => entry.id === user.primaryEmailAddressId
        )?.emailAddress ?? user.emailAddresses[0]?.emailAddress
      )?.trim().toLowerCase() ?? null;

    if (!email) return null;

    await convexServerCall("/users/create", {
      userId,
      clerkId: userId,
      email,
      firstName: user.firstName ?? undefined,
      lastName: user.lastName ?? undefined,
      role: "student",
    }).catch(() => undefined);

    return {
      userId,
      email,
      firstName: user.firstName ?? null,
      lastName: user.lastName ?? null,
    };
  } catch {
    return null;
  }
}

export async function findClerkUserIdByEmail(email: string): Promise<string | null> {
  try {
    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    if (!clerkSecretKey) {
      return null;
    }
    const normalizedEmail = email.toLowerCase().trim();
    const queryParams = new URLSearchParams({ email_address: normalizedEmail });
    const response = await fetch(`https://api.clerk.com/v1/users?${queryParams}`, {
      headers: {
        Authorization: `Bearer ${clerkSecretKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return null;
    }
    const json = await response.json();
    const parseResult = clerkUserSchema.safeParse(json);
    if (!parseResult.success) {
      return null;
    }
    const users: ClerkUser[] = parseResult.data;
    const user = users.find((u) =>
      u.email_addresses.some((addr) => addr.email_address.toLowerCase() === normalizedEmail)
    );
    return user?.id ?? null;
  } catch {
    return null;
  }
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export type EmailResult = { id: string | null; ok: boolean };

export function parseEmailResult(
  res: { ok: true; id: string | null } | { ok: false; skipped?: true; error?: string }
): EmailResult {
  if (res.ok) {
    return { ok: true, id: res.id ?? null };
  }
  return { ok: false, id: null };
}

export function formatPrice(amount: string | null, currency: string): string {
  if (amount === null || amount === undefined) return "N/A";
  return `${currency} ${amount}`;
}

/**
 * Whether a forced fulfilment retry may continue with an existing seat.
 *
 * The seat read-back fallback must not paper over a refund or a rollover that
 * happened after the worker read the pack: both close the pack and release the
 * seat, and continuing would send a confirmation/onboarding for money that was
 * returned or sessions that moved to a newer pack.
 */
export function canAcceptExistingSeat(
  seat: { status?: string | null } | null,
  pack: {
    status?: string | null;
    refundClosedAt?: number | null;
    rolledIntoPackId?: string | null;
  } | null
): boolean {
  if (!seat) return false;
  if (seat.status === "released") return false;
  if (!pack) return false;
  if (pack.status === "refunded") return false;
  if (pack.refundClosedAt !== undefined && pack.refundClosedAt !== null) {
    return false;
  }
  if (pack.rolledIntoPackId !== undefined && pack.rolledIntoPackId !== null) {
    return false;
  }
  return true;
}
