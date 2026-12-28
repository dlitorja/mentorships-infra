import { NextResponse } from "next/server";
import { validateEmail, sanitizeArtGoals } from "@/lib/validation";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/convex";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await request.json();
    const { email, artGoals } = body;

    if (!email) {
      return NextResponse.json({ error: "Email is required" }, { status: 400 });
    }

    const normalizedEmail = validateEmail(email);
    if (!normalizedEmail) {
      return NextResponse.json({ error: "Invalid email format" }, { status: 400 });
    }

    const sanitizedArtGoals = sanitizeArtGoals(artGoals);

    const convex = getConvexClient();
    const result = await convex.mutation(api.contacts.addContact, {
      email: normalizedEmail,
      artGoals: sanitizedArtGoals || undefined,
      source: "matching_form",
      optedIn: true,
    });

    return NextResponse.json(
      { success: true, contact: result.contact },
      { status: result.created ? 201 : 200 }
    );
  } catch (error) {
    const data = isRecord(error) && isRecord(error.data) ? error.data : null;
    if (data?.code === "RATE_LIMITED") {
      const retryAfter =
        typeof data.retryAfter === "number" && Number.isFinite(data.retryAfter)
          ? Math.max(1, Math.ceil(data.retryAfter))
          : 60;
      console.warn(
        JSON.stringify({
          event: "rate_limit_http",
          metric: "convex_rate_limiter_pilot",
          route: "POST /api/contacts",
          status: 429,
          retryAfterSeconds: retryAfter,
        }),
      );
      return NextResponse.json(
        { error: "Too Many Requests", code: "RATE_LIMITED", retryAfter },
        { status: 429, headers: { "Retry-After": String(retryAfter) } }
      );
    }
    console.error("Failed to add email to contacts:", error);
    return NextResponse.json(
      { error: "Failed to add email to contacts" },
      { status: 500 }
    );
  }
}