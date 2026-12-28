import { NextResponse } from "next/server";
import { auth, currentUser } from "@clerk/nextjs/server";
import { z } from "zod";
import { randomUUID } from "crypto";
import { api } from "@/convex/_generated/api";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { isUnauthorizedError, isForbiddenError } from "@/lib/errors";
import { inngest } from "@/inngest/client";
import { isActiveUser } from "@/lib/auth-helpers";

function getAdminEmails(): string[] {
  const raw = process.env.ADMIN_EMAILS;
  if (raw) {
    const emails = raw.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (emails.length === 0) {
      throw new Error("ADMIN_EMAILS is configured but contains no valid email addresses");
    }
    return emails;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("Missing required environment variable: ADMIN_EMAILS");
  }
  return ["admin@huckleberry.art"];
}

type InventoryResponse =
  | { oneOnOneInventory: number; groupInventory: number }
  | { error: string; errorId: string };

type InventoryUpdateResponse =
  | { success: true; oneOnOneInventory: number; groupInventory: number }
  | { error: string; errorId: string };

const inventoryQuerySchema = z.object({
  userId: z.string().min(1),
});

const inventoryUpdateSchema = z.object({
  userId: z.string().min(1),
  oneOnOneInventory: z.number().int().min(0).optional(),
  groupInventory: z.number().int().min(0).optional(),
});

/**
 * GET /api/instructor/inventory?userId=...
 * Returns inventory counts (one-on-one and group) for a given instructor userId.
 * Requires authentication. The underlying Convex query needs the caller's JWT,
 * so unauthenticated requests return 401.
 * Intended for admin UI but not restricted to admin callers.
 */
async function handleGet(
  request: Request
): Promise<NextResponse<InventoryResponse>> {
  const errorId = randomUUID();

  try {
    const { searchParams } = new URL(request.url);
    const userId = searchParams.get("userId");

    const validated = inventoryQuerySchema.parse({ userId });
    const convex = await getAuthenticatedConvexClient();

    const instructor = await convex.query(api.instructors.getInstructorByUserId, {
      userId: validated.userId,
    });

    if (!instructor) {
      return NextResponse.json(
        { error: "Instructor not found", errorId },
        { status: 404 }
      );
    }

    return NextResponse.json({
      oneOnOneInventory: instructor.oneOnOneInventory ?? 0,
      groupInventory: instructor.groupInventory ?? 0,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0]?.message || "Invalid request", errorId },
        { status: 400 }
      );
    }
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized", errorId }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden", errorId }, { status: 403 });
    }
    console.error(`Inventory GET error [${errorId}]:`, error);
    return NextResponse.json(
      { error: "Failed to get inventory", errorId },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/instructor/inventory
 * Updates inventory counts (one-on-one and group) for an instructor.
 * Requires admin role (checked via ADMIN_EMAILS). Triggers inventory/available
 * Inngest event if either inventory transitions from 0 to >0.
 */
async function handlePut(
  request: Request
): Promise<NextResponse<InventoryUpdateResponse>> {
  const errorId = randomUUID();

  try {
    const { userId } = await auth();

    if (!userId) {
      return NextResponse.json(
        { error: "Authentication required", errorId },
        { status: 401 }
      );
    }
    if (!(await isActiveUser(userId))) {
      return NextResponse.json({ error: "Forbidden", errorId }, { status: 403 });
    }

    const user = await currentUser();
    const primaryEmailId = user?.primaryEmailAddressId;
    const primaryEmail = primaryEmailId
      ? user.emailAddresses?.find(e => e.id === primaryEmailId)?.emailAddress
      : null;
    const adminEmails = getAdminEmails();
    const isAdmin = primaryEmail ? adminEmails.includes(primaryEmail.toLowerCase()) : false;

    if (!isAdmin) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required", errorId },
        { status: 403 }
      );
    }

    const body = await request.json();
    const validated = inventoryUpdateSchema.parse(body);
    const convex = await getAuthenticatedConvexClient();

    const instructor = await convex.query(api.instructors.getInstructorByUserId, {
      userId: validated.userId,
    });

    if (!instructor) {
      return NextResponse.json(
        { error: "Instructor not found", errorId },
        { status: 404 }
      );
    }

    const currentOneOnOne = instructor.oneOnOneInventory ?? 0;
    const currentGroup = instructor.groupInventory ?? 0;

    const newOneOnOne = validated.oneOnOneInventory ?? currentOneOnOne;
    const newGroup = validated.groupInventory ?? currentGroup;

    await convex.mutation(api.instructors.updateInstructor, {
      id: instructor._id,
      oneOnOneInventory: newOneOnOne,
      groupInventory: newGroup,
    });

    const shouldNotifyOneOnOne =
      currentOneOnOne === 0 && newOneOnOne > 0;
    const shouldNotifyGroup =
      currentGroup === 0 && newGroup > 0;

    if (shouldNotifyOneOnOne) {
      try {
        await inngest.send({
          name: "inventory/available",
          data: {
            instructorUserId: validated.userId,
            type: "one-on-one",
            inventory: newOneOnOne,
          },
        });
      } catch (notifyError) {
        console.error(
          `Failed to send one-on-one notification for user ${validated.userId}:`,
          notifyError
        );
      }
    }

    if (shouldNotifyGroup) {
      try {
        await inngest.send({
          name: "inventory/available",
          data: {
            instructorUserId: validated.userId,
            type: "group",
            inventory: newGroup,
          },
        });
      } catch (notifyError) {
        console.error(
          `Failed to send group notification for user ${validated.userId}:`,
          notifyError
        );
      }
    }

    return NextResponse.json({
      success: true,
      oneOnOneInventory: newOneOnOne,
      groupInventory: newGroup,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0]?.message || "Invalid request data", errorId },
        { status: 400 }
      );
    }
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized", errorId }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden", errorId }, { status: 403 });
    }

    console.error(`Inventory PUT error [${errorId}]:`, error);
    return NextResponse.json(
      { error: "Failed to update inventory", errorId },
      { status: 500 }
    );
  }
}

export const GET = handleGet;
export const PUT = handlePut;