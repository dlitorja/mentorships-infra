import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/convex";
import { isSeminarMvpEnabled } from "@/lib/seminar-feature";
import { normalizeSeminarSlug } from "../../../../../../../convex/lib/seminarPolicy";

export const dynamic = "force-dynamic";

const signupSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
): Promise<NextResponse> {
  if (!isSeminarMvpEnabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const { slug: rawSlug } = await context.params;
  const slug = normalizeSeminarSlug(rawSlug);
  if (!slug) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = signupSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.issues },
      { status: 400 }
    );
  }

  try {
    const convex = getConvexClient();
    const result = await convex.mutation(api.seminars.registerForSeminar, {
      slug,
      name: parsed.data.name,
      email: parsed.data.email,
    });
    switch (result.result) {
      case "registered":
        return NextResponse.json(
          {
            ok: true,
            status: "registered",
            capacityRemaining: result.capacityRemaining,
          },
          { status: 201 }
        );
      case "already_registered":
        return NextResponse.json(
          {
            ok: false,
            error: "Already registered for this seminar",
            capacityRemaining: result.capacityRemaining,
          },
          { status: 409 }
        );
      case "full":
        return NextResponse.json(
          { ok: false, error: "Seminar is full" },
          { status: 409 }
        );
      case "not_found":
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      case "not_open":
        return NextResponse.json(
          { ok: false, error: "Seminar is not open for registration" },
          { status: 409 }
        );
      case "closed":
        return NextResponse.json(
          { ok: false, error: "Registration is closed" },
          { status: 409 }
        );
      case "invalid":
        return NextResponse.json({ error: "Invalid input" }, { status: 400 });
    }
  } catch (error) {
    console.error("Failed to register for seminar", error);
    return NextResponse.json({ error: "Unable to register" }, { status: 500 });
  }
}
