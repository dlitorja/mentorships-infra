import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { isSeminarMvpEnabled } from "@/lib/seminar-feature";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import { SEMINAR_MAX_CAPACITY } from "../../../../../../convex/lib/seminarPolicy";

export const dynamic = "force-dynamic";

const listQuerySchema = z.object({
  numItems: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).optional(),
});

const dateValueSchema = z
  .union([z.number().finite(), z.string().min(1)])
  .transform((value, ctx) => {
    const parsed = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(parsed)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid date" });
      return z.NEVER;
    }
    return parsed;
  });

const createSeminarSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    slug: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(5000).optional(),
    hostName: z.string().trim().max(120).optional(),
    startAt: dateValueSchema,
    endAt: dateValueSchema.optional(),
    timezone: z.string().trim().max(80).optional(),
    capacity: z.number().int().min(1).max(SEMINAR_MAX_CAPACITY),
    status: z.enum(["draft", "published"]).optional(),
  })
  .refine((value) => value.endAt === undefined || value.endAt > value.startAt, {
    message: "endAt must be after startAt",
    path: ["endAt"],
  });

function notFoundResponse(): NextResponse {
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

function errorResponse(error: unknown, fallback: string): NextResponse {
  if (isUnauthorizedError(error)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (isForbiddenError(error)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const message = error instanceof Error ? error.message : "";
  if (message.includes("Seminar MVP is disabled")) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (message.includes("Admin access required") || message.includes("Unauthorized")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (message.includes("Seminar slug already exists")) {
    return NextResponse.json({ error: "Seminar slug already exists" }, { status: 409 });
  }
  if (message.includes("Invalid ")) {
    return NextResponse.json({ error: message }, { status: 400 });
  }
  console.error(fallback, error);
  return NextResponse.json({ error: fallback }, { status: 500 });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!isSeminarMvpEnabled()) return notFoundResponse();
  try {
    const { requireRoleForApi } = await import("@/lib/auth-helpers");
    await requireRoleForApi("admin");

    const parsed = listQuerySchema.safeParse(
      Object.fromEntries(new URL(req.url).searchParams)
    );
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid query" }, { status: 400 });
    }
    const convex = await getAuthenticatedConvexClient();
    const result = await convex.query(api.seminars.listSeminars, {
      paginationOpts: {
        numItems: parsed.data.numItems,
        cursor: parsed.data.cursor ?? null,
      },
    });
    return NextResponse.json({
      items: result.page,
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    });
  } catch (error: unknown) {
    return errorResponse(error, "Failed to list seminars");
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!isSeminarMvpEnabled()) return notFoundResponse();
  try {
    const { requireRoleForApi } = await import("@/lib/auth-helpers");
    await requireRoleForApi("admin");

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const parsed = createSeminarSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid input", details: parsed.error.issues },
        { status: 400 }
      );
    }

    const convex = await getAuthenticatedConvexClient();
    const created = await convex.mutation(api.seminars.createSeminar, parsed.data);
    if (!created) {
      return NextResponse.json({ error: "Failed to create seminar" }, { status: 500 });
    }
    return NextResponse.json(
      {
        item: {
          id: created._id,
          slug: created.slug,
          title: created.title,
          description: created.description ?? null,
          hostName: created.hostName ?? null,
          startAt: created.startAt,
          endAt: created.endAt ?? null,
          timezone: created.timezone ?? null,
          capacity: created.capacity,
          status: created.status,
          createdAt: created.createdAt,
        },
      },
      { status: 201 }
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to create seminar");
  }
}
