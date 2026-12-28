import { auth } from "@clerk/nextjs/server";
import {
  assertActiveUser,
  getServerUserRole,
  requireActiveUser,
} from "@/lib/auth-helpers";

export class UnauthorizedError extends Error {
  constructor(message = "Unauthorized") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

export function isUnauthorizedError(error: unknown): error is UnauthorizedError {
  return error instanceof UnauthorizedError;
}

export async function requireAuth() {
  try {
    return await requireActiveUser();
  } catch (error) {
    // Preserve this module's typed UnauthorizedError for callers/tests while
    // still failing closed for deleted accounts and backend outages.
    if (error instanceof Error && error.name === "UnauthorizedError") {
      throw new UnauthorizedError(error.message);
    }
    throw error;
  }
}

export async function getUser() {
  const { userId } = await auth();
  if (!userId) {
    return null;
  }
  try {
    await assertActiveUser(userId);
  } catch {
    return null;
  }
  return { id: userId };
}

export type DbUser = {
  id: string;
  role: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  timeZone?: string;
};

export async function requireDbUser(): Promise<DbUser> {
  // Delegate to getDbUser to keep behavior consistent
  return getDbUser();
}

export async function getDbUser(): Promise<DbUser> {
  const { userId, sessionClaims } = await auth();
  if (!userId) {
    throw new UnauthorizedError();
  }
  await assertActiveUser(userId);
  // Fast path: use claims role when present; fallback to server API.
  // `getServerUserRole` now returns `{ role, hasKey }` (HUC-47 refactor
  // so callers can distinguish stale-JWT demotions from no-key-at-all);
  // we only need the role here.
  const claimsRole = (sessionClaims?.publicMetadata as Record<string, unknown> | undefined)?.role;
  const role =
    typeof claimsRole === "string" && ["admin", "instructor", "student"].includes(claimsRole)
      ? (claimsRole as string)
      : (await getServerUserRole(userId)).role;
  return { id: userId, role, timeZone: undefined };
}
