import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@clerk/nextjs/server";
import { requireInstructor, UnauthorizedError, ForbiddenError } from "@/lib/auth";
import { initiateMultipartUpload, abortMultipartUpload, MAX_MULTIPART_UPLOAD_BYTES } from "@mentorships/storage";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import { isAllowedContentType } from "@/lib/limits";
import { verifyTurnstileToken, classifyTurnstileFailure, getClientIp } from "@mentorships/security";

interface User {
  userId: string;
  role: string;
}

function getStringProperty(error: unknown, key: string): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = Reflect.get(error, key);
  return typeof value === "string" ? value : undefined;
}

function getMetadataRequestId(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const metadata = Reflect.get(error, "$metadata");
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const requestId = Reflect.get(metadata, "requestId");
  return typeof requestId === "string" ? requestId : undefined;
}

const initiateSchema = z.object({
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1),
  // Per-file size limit is enforced below so we can return a clear 413 instead
  // of a generic schema validation error.
  size: z.number().positive(),
  instructorId: z.string().trim().min(1).optional(),
  // Upload without assigning an instructor. Admins and video editors
  // may use this; instructors always upload to their own storage.
  // Mutually exclusive with `instructorId`.
  unassigned: z.boolean().optional(),
  turnstileToken: z.string().min(1),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  let targetInstructorId: string | undefined;

  try {
    const dbUser = await requireInstructor() as User;
    const { getToken } = await auth();
    const convexToken = await getToken({ template: "convex" }) ?? undefined;
    const body = await request.json();

    const parsed = initiateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { filename, contentType, size, instructorId, unassigned, turnstileToken } = parsed.data;

    if (unassigned === true && instructorId !== undefined) {
      return NextResponse.json(
        { error: "Specify either instructorId or unassigned, not both" },
        { status: 400 }
      );
    }

    const ip = getClientIp(request);
    const verification = await verifyTurnstileToken(turnstileToken, {
      remoteIp: ip,
      action: "upload-initiate",
    });
    if (!verification.success) {
      // Never log the token itself. The error codes distinguish a transient
      // challenge failure (retry with a fresh token) from a configuration
      // problem (wrong secret/sitekey/action), which the old boolean-only
      // check could not tell apart.
      const failure = classifyTurnstileFailure(verification.errorCodes);
      console.warn("Turnstile verification failed for upload initiate", {
        action: "upload-initiate",
        errorCodes: failure.errorCodes,
        retryable: failure.retryable,
        hostname: verification.hostname,
      });
      return NextResponse.json(
        {
          error: "Turnstile verification failed",
          code: "turnstile-verification-failed",
          retryable: failure.retryable,
          details: { turnstileErrorCodes: failure.errorCodes },
        },
        { status: 401 }
      );
    }

    const isUnassigned = unassigned === true;
    let isDelegatedUpload = false;

    if (isUnassigned) {
      // Unassigned uploads are an admin/editor feature. Instructors own
      // their own storage and must always target themselves.
      if (dbUser.role === "instructor") {
        return NextResponse.json(
          { error: "Instructors can only upload to their own storage" },
          { status: 403 }
        );
      }

      if (dbUser.role === "video_editor") {
        // Mirror the mutation's eligibility + quota-union pre-check so
        // the user gets a clean 403 instead of a generic server error.
        // `createUpload` remains authoritative for concurrent races.
        const assignments = await fetchQuery(
          api.videoEditorAssignments.getVideoEditorAssignments,
          { videoEditorId: dbUser.userId },
          { token: convexToken }
        ) as Array<{ instructorId?: string; storageQuotaBytes?: number }>;

        if (assignments.length === 0) {
          return NextResponse.json(
            { error: "You are not assigned to any instructor" },
            { status: 403 }
          );
        }

        const hasOpenAssignment = assignments.some(
          (a) => a.instructorId === undefined
        );
        const specificAssignments = assignments.filter(
          (a) => a.instructorId !== undefined
        );

        // Stale assignments (deleted instructor / role removed) do not
        // grant upload rights and must not affect the quota union.
        // Matches `createUpload`.
        let activeSpecificAssignments = specificAssignments;
        if (!hasOpenAssignment) {
          const activeInstructors = await fetchQuery(
            api.users.getActiveUsersByRole,
            { role: "instructor" },
            { token: convexToken }
          ) as Array<{ userId: string }>;
          const activeInstructorIds = new Set(
            activeInstructors.map((u) => u.userId)
          );
          activeSpecificAssignments = specificAssignments.filter(
            (a) =>
              a.instructorId !== undefined &&
              activeInstructorIds.has(a.instructorId)
          );
          if (activeSpecificAssignments.length === 0) {
            return NextResponse.json(
              { error: "You are not assigned to any instructor" },
              { status: 403 }
            );
          }
        }

        const everySpecificAssignmentHasQuota =
          !hasOpenAssignment &&
          activeSpecificAssignments.length > 0 &&
          activeSpecificAssignments.every(
            (a) => a.storageQuotaBytes !== undefined
          );

        if (everySpecificAssignmentHasQuota) {
          const totalQuota = activeSpecificAssignments.reduce(
            (sum, a) => sum + (a.storageQuotaBytes ?? 0),
            0
          );
          const stats = await fetchQuery(
            api.instructorUploads.getVideoEditorTotalStorageStats,
            { videoEditorId: dbUser.userId },
            { token: convexToken }
          ) as { usedBytes: number };
          if (stats.usedBytes + size > totalQuota) {
            return NextResponse.json(
              { error: "Video editor storage quota exceeded for unassigned uploads" },
              { status: 403 }
            );
          }
        }
      }

      // No instructor to authorize against; the Convex mutation
      // re-validates and aborts the B2 multipart session if it rejects.
      targetInstructorId = undefined;
    } else {
      targetInstructorId = instructorId ?? dbUser.userId;
      isDelegatedUpload = dbUser.userId !== targetInstructorId;

      if (isDelegatedUpload) {
        if (dbUser.role === "instructor") {
          return NextResponse.json(
            { error: "Instructors can only upload to their own storage" },
            { status: 403 }
          );
        }
        if (dbUser.role === "video_editor") {
          const assignmentWithStorage = await fetchQuery(
            api.videoEditorAssignments.getVideoEditorAssignmentWithStorage,
            { videoEditorId: dbUser.userId, instructorId: targetInstructorId },
            { token: convexToken }
          );
          if (!assignmentWithStorage?.assignment) {
            const openAssignment = await fetchQuery(
              api.videoEditorAssignments.getVideoEditorOpenAssignment,
              { videoEditorId: dbUser.userId },
              { token: convexToken }
            );
            if (!openAssignment) {
              return NextResponse.json(
                { error: "You are not assigned to this instructor" },
                { status: 403 }
              );
            }
          } else {
            const quota = assignmentWithStorage.assignment.storageQuotaBytes;
            if (quota !== undefined && quota !== null) {
              if (assignmentWithStorage.usedBytes + size > quota) {
                return NextResponse.json(
                  { error: "Video editor storage quota exceeded for this instructor" },
                  { status: 403 }
                );
              }
            }
          }
        }
      }
    }

    if (!isAllowedContentType(contentType)) {
      return NextResponse.json(
        { error: "Invalid file type. Allowed: video/mp4, video/quicktime, video/x-msvideo, video/webm, video/x-matroska, video/mpeg" },
        { status: 400 }
      );
    }

    if (size > MAX_MULTIPART_UPLOAD_BYTES) {
      return NextResponse.json(
        { error: "File too large. Maximum single upload size is 20GB" },
        { status: 413 }
      );
    }

    // Per-instructor storage quotas for video editors are enforced inside
    // the `createUpload` mutation so OCC catches concurrent uploads that
    // race past the route-side pre-check above. Instructors and admins have
    // no storage cap; only delegated video-editor uploads are limited by an
    // explicit per-instructor quota configured in /admin/video-editors.

    const sanitizedFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const fileId = crypto.randomUUID();

    // For unassigned uploads the uploader is the only non-admin with
    // access until an instructor is assigned, so a video editor must be
    // recorded as `uploadedById`. Admin unassigned uploads leave it
    // unset (admins already have access; no editor counter to update).
    const uploadedById = isUnassigned
      ? dbUser.role === "video_editor"
        ? dbUser.userId
        : undefined
      : isDelegatedUpload
        ? dbUser.userId
        : undefined;

    const upload = await initiateMultipartUpload({
      fileId,
      filename: sanitizedFilename,
      contentType,
      size,
      instructorId: targetInstructorId,
    });

    try {
      await fetchMutation(api.instructorUploads.createUpload, {
        id: fileId,
        instructorId: targetInstructorId,
        filename: upload.key,
        originalName: filename,
        contentType,
        size,
        uploadedById,
      }, { token: convexToken });
    } catch (error) {
      // Authoritative mutation rejected the upload (e.g., assignment removed,
      // quota exceeded, or concurrent cap violation). Abort the B2 multipart
      // upload so we do not leave orphaned multipart state.
      try {
        await abortMultipartUpload({ key: upload.key, uploadId: upload.uploadId });
      } catch (abortError) {
        console.error("Failed to abort orphaned multipart upload after createUpload rejection:", {
          fileId,
          key: upload.key,
          uploadId: upload.uploadId,
          error: abortError instanceof Error ? abortError.message : String(abortError),
        });
      }
      throw error;
    }

    try {
      await fetchMutation(api.instructorUploads.updateUploadStarted, {
        id: fileId,
        b2UploadId: upload.uploadId,
      }, { token: convexToken });
    } catch (error) {
      // Metadata update failed after the upload record was created but before
      // b2UploadId was persisted. Try to abort the B2 multipart upload directly
      // and then delete the pending Convex row. If either of those fails, fall
      // back to marking the row for cleanup so the storage-deletion retry path
      // can reconcile the orphaned multipart state using the persisted
      // b2UploadId.
      let abortSucceeded = false;
      try {
        await abortMultipartUpload({ key: upload.key, uploadId: upload.uploadId });
        abortSucceeded = true;
      } catch (abortError) {
        console.error("Failed to abort orphaned multipart upload after updateUploadStarted failure:", {
          fileId,
          key: upload.key,
          uploadId: upload.uploadId,
          error: abortError instanceof Error ? abortError.message : String(abortError),
        });
      }

      let rowDeleted = false;
      if (abortSucceeded) {
        try {
          await fetchMutation(api.instructorUploads.deleteUpload, { id: fileId }, { token: convexToken });
          rowDeleted = true;
        } catch (deleteError) {
          console.error("Failed to delete upload record after updateUploadStarted failure:", {
            fileId,
            key: upload.key,
            uploadId: upload.uploadId,
            error: deleteError instanceof Error ? deleteError.message : String(deleteError),
          });
        }
      }

      if (!rowDeleted) {
        try {
          await fetchMutation(api.instructorUploads.markUploadForCleanup, {
            id: fileId,
            b2UploadId: upload.uploadId,
          }, { token: convexToken });
        } catch (cleanupError) {
          console.error("Failed to mark upload for cleanup after updateUploadStarted failure:", {
            fileId,
            key: upload.key,
            uploadId: upload.uploadId,
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          });
        }
      }
      throw error;
    }

    return NextResponse.json({
      fileId,
      uploadId: upload.uploadId,
      key: upload.key,
      partSize: upload.partSize,
      partCount: upload.partCount,
      presignedUrls: upload.presignedUrls,
    });
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }
    if (error instanceof ForbiddenError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }

    const code = getStringProperty(error, "code");
    const requestId = getMetadataRequestId(error);
    const name = getStringProperty(error, "name");

    console.error("Upload initiate error:", {
      message: error instanceof Error ? error.message : String(error),
      code,
      requestId,
      name,
      instructorId: targetInstructorId ?? undefined,
    });

    if (error instanceof Error) {
      // Authoritative rejections from `createUpload` (concurrent
      // assignment/quota changes after the route pre-check). The B2
      // multipart session has already been aborted above.
      if (
        error.message.includes("storage quota exceeded") ||
        error.message.includes("You are not assigned")
      ) {
        return NextResponse.json({ error: error.message }, { status: 403 });
      }
      if (error.message.includes("Admins cannot upload on behalf")) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }

      // Known validation failures surfaced by the storage package. These should
      // be reported as client errors, not server errors.
      if (error.message.includes("Invalid file size")) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      if (error.message.includes("Maximum 200 parts allowed")) {
        return NextResponse.json(
          { error: "File too large. Maximum single upload size is 20GB" },
          { status: 413 }
        );
      }

      // S3/B2 client errors that indicate a malformed or unsupported request.
      // Provider configuration problems (NoSuchBucket, AccessDenied,
      // InvalidAccessKeyId, SignatureDoesNotMatch) are server-side issues from
      // the user's perspective and are intentionally left as 500 below.
      const clientErrorCodes = new Set([
        "BucketAlreadyExists",
        "BucketAlreadyOwnedByYou",
        "EntityTooLarge",
        "EntityTooSmall",
        "InvalidArgument",
        "InvalidDigest",
        "InvalidObjectState",
        "InvalidRequest",
        "InvalidToken",
        "KeyTooLong",
        "MalformedXML",
        "MethodNotAllowed",
        "NotImplemented",
        "OperationAborted",
        "RequestNotSupported",
      ]);
      const isClientError = code && clientErrorCodes.has(code);
      if (isClientError) {
        return NextResponse.json(
          { error: error.message, ...(code ? { code } : {}) },
          { status: 400 }
        );
      }
      // Server errors (B2 5xx, provider configuration issues, runtime failures)
      // should not leak internal details to the client. Diagnostics are already
      // logged above via console.error.
      return NextResponse.json({ error: "Upload initiation failed" }, { status: 500 });
    }

    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}