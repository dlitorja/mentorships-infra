import { NextRequest, NextResponse } from "next/server";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/convex";
import { isSeminarMvpEnabled } from "@/lib/seminar-feature";
import { normalizeSeminarSlug } from "../../../../../../convex/lib/seminarPolicy";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ slug: string }> }
): Promise<NextResponse> {
  if (!isSeminarMvpEnabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const { slug: rawSlug } = await context.params;
  const slug = normalizeSeminarSlug(rawSlug);
  if (!slug) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    const convex = getConvexClient();
    const seminar = await convex.query(api.seminars.getPublicSeminarBySlug, {
      slug,
    });
    if (!seminar) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ seminar });
  } catch (error) {
    console.error("Failed to load seminar", error);
    return NextResponse.json({ error: "Unable to load seminar" }, { status: 500 });
  }
}
