import { NextResponse } from "next/server";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/convex";
import { getConvexAuthToken, requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import {
  NEETOCAL_PROOF_PACKAGE_ROUTE,
  ProofPackageProjectionError,
  buildNeetoCalProofPackageResponse,
} from "@/lib/neetocal/proofPackage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, max-age=0",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
};

function errorResponse(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status, headers: NO_STORE_HEADERS });
}

/**
 * GET /api/admin/neetocal/proof-package
 *
 * Admin-only, read-only sanitized NeetoCal proof-package export. Auth uses the
 * existing Clerk admin session (`requireRoleForApi("admin")` + Convex admin
 * gate); no public access, query token, API key, secret, or BWS. Performs no
 * mutations/audit writes/vendor calls and returns only allowlisted fields in
 * canonical JSON with artifact + manifest SHA-256.
 */
export async function GET(): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");
    const token = await getConvexAuthToken();
    if (!token) return errorResponse(401, "Unauthorized");

    const convex = getConvexClient();
    convex.setAuth(token);
    const projection = await convex.query(
      api.neetocal.getNeetoCalProofPackageForAdmin,
      {}
    );
    const built = buildNeetoCalProofPackageResponse(projection, {
      capturedAtUtc: new Date().toISOString(),
      capturedBy: "admin-route-read-only",
    });

    return new NextResponse(built.canonicalJson, {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  } catch (error) {
    let status = 500;
    let message = "Internal server error";
    let actorRole = "admin";
    if (isUnauthorizedError(error)) {
      status = 401;
      message = "Unauthorized";
      actorRole = "unauthenticated";
    } else if (isForbiddenError(error)) {
      status = 403;
      message = "Forbidden: Admin role required";
      actorRole = "non_admin";
    } else if (error instanceof ProofPackageProjectionError) {
      status = 500;
      message = "Proof package projection failed";
    }
    console.error("[neetocal-proof-package] request failed", {
      route: NEETOCAL_PROOF_PACKAGE_ROUTE,
      status,
      actorRole,
    });
    return errorResponse(status, message);
  }
}
