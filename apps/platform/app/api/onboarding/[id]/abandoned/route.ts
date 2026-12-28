import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@clerk/nextjs/server";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { convexIdSchema } from "@/lib/validators";
import { isUnauthorizedError, isForbiddenError } from "@/lib/errors";
import { reportError } from "@/lib/observability";
import { ONBOARDING_QUESTIONNAIRE_VERSION } from "@/lib/workspace-constants";
import { readJsonBody } from "@/lib/api/read-json-body";
import { isActiveUser } from "@/lib/auth-helpers";

/**
 * POST /api/onboarding/[id]/abandoned — heartbeat beacon the
 * client fires on `beforeunload`. Greptile round-17 P1:
 * previously this only stamped `lastSeenAt`. If the student
 * had pending debounced autosaves when they closed the tab,
 * those answers were lost. The route now ALSO saves any
 * answers/inspirations the client included in the beacon
 * body so closing the tab during the 500 ms debounce
 * window doesn't drop the latest edits.
 *
 * Both writes are best-effort: the response is intentionally
 * tiny and always `ok: true` so a flaky network on close
 * doesn't keep the page from unloading. Server-side errors
 * are surfaced via `reportError` so a regression is
 * observable in logs.
 */
const beaconBodySchema = z
  .object({
    answers: z
      .array(
        z.object({
          questionId: z.string().min(1),
          answerText: z.string().max(8000),
        })
      )
      .optional(),
    inspirations: z
      .array(z.object({ name: z.string().min(1).max(120) }))
      .max(8)
      .optional(),
    // Greptile round-18 P1 #1: monotonic save counter the
    // client sends with every save (autosave + tab-close
    // flush) so the server can reject out-of-order requests.
    clientSaveId: z.number().int().nonnegative().optional(),
    // HUC-93: closing-tab snapshot timestamp. Captured by
    // the form's beforeunload + unmount handlers at the
    // moment they snapshot answers/inspirations, NOT at
    // request-arrival time. The mutation uses this to gate
    // `force: true` against `existing.updatedAt` so a stale
    // tab can't clobber a fresher sibling tab's edits. The
    // route forwards the field verbatim; if the client
    // omits it and the route is asked to force:true, the
    // mutation throws — which surfaces in `reportError`
    // rather than silently accepting the write.
    payloadCapturedAt: z.number().int().nonnegative().optional(),
  })
  .partial();

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    const { userId } = await auth();
    if (!userId) {
      // Beacon should not produce noisy auth failures on close.
      return NextResponse.json({ ok: true });
    }
    if (!(await isActiveUser(userId))) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const { id } = await params;
    const onboardingId = convexIdSchema.parse(id) as Id<"adminOnboardings">;
    const convex = await getAuthenticatedConvexClient();

    // Try to parse the body, but treat parse failure as an
    // empty beacon — we never want to block the unload.
    let parsed: z.infer<typeof beaconBodySchema> = {};
    try {
      const raw = await readJsonBody(req);
      parsed = beaconBodySchema.parse(raw);
    } catch {
      parsed = {};
    }

    // If the client included pending answers/inspirations,
    // flush them through the same save mutation the autosave
    // chain uses. Only stamp the server's known questionText
    // so we don't accept arbitrary text from the wire.
    // Greptile round-23 P1 #1: distinguish "supplied-as-empty"
    // (intentional clear — student wiped their answers) from
    // "absent" (no client state). Only skip the save when both
    // fields are absent. Empty arrays represent the user's
    // latest intent and must reach the server.
    const answersSupplied = parsed.answers !== undefined;
    const inspirationsSupplied = parsed.inspirations !== undefined;
    if (answersSupplied || inspirationsSupplied) {
      const { ONBOARDING_QUESTIONS } = await import(
        "@/lib/onboarding-questions"
      );
      const stamped = (parsed.answers ?? []).map((a) => ({
        questionId: a.questionId,
        questionText:
          ONBOARDING_QUESTIONS.find((q) => q.id === a.questionId)?.label ?? "",
        answerText: a.answerText,
      }));
      await convex.mutation(
        (api as any).onboardingQuestionnaire.saveQuestionnaireDraft,
        {
          onboardingId,
          questionnaireVersion: ONBOARDING_QUESTIONNAIRE_VERSION,
          answers: stamped,
          inspirations: parsed.inspirations ?? [],
          // Greptile round-18 P1 #1: forward the client's
          // monotonic save counter so the server can reject
          // out-of-order writes. Missing here = 0; the server
          // treats it as the first save.
          clientSaveId: parsed.clientSaveId ?? 0,
          // Greptile round-27 P1 #14: this is the tab-close
          // beacon. The closing tab has the most-recent user
          // activity (otherwise they wouldn't be closing it)
          // but its local counter may be below the latest
          // stored value because another tab has been saving
          // in the meantime. Force the save so the closing
          // tab's latest edits land instead of being dropped
          // by the server's strict-greater-than guard.
          // HUC-93: forwarded only when the client supplied
          // a `payloadCapturedAt`. The form captures this at
          // snapshot-build time on the closing tab; if the
          // body parse fails we already short-circuit to an
          // empty mutation skip above.
          force: true,
          ...(typeof parsed.payloadCapturedAt === "number"
            ? { payloadCapturedAt: parsed.payloadCapturedAt }
            : {}),
        } as any
      );
    }

    await convex.mutation(
      (api as any).onboardingQuestionnaire.recordQuestionnaireSeen,
      { onboardingId } as any
    );

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (isUnauthorizedError(err) || isForbiddenError(err)) {
      return NextResponse.json({ ok: true });
    }
    reportError({ source: "api:onboarding.abandoned.POST", error: err instanceof Error ? err : new Error(String(err)) });
    return NextResponse.json({ ok: true });
  }
}
