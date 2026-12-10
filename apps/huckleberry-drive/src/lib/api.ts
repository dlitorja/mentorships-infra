import { withDriveBasePath } from "@/lib/drive-urls";

export interface FileItem {
  id: string;
  originalName: string;
  contentType: string;
  size: number;
  status: string;
  transferStatus: string | null;
  createdAt: Date;
  archivedAt: Date | null;
  errorMessage: string | null;
  instructorId?: string;
  uploadedById?: string;
  deletedAt?: number | null;
}

export interface StorageUsage {
  usedBytes: number;
  limitBytes: number | null;
  fileCount: number;
  instructorCount?: number;
  // True when the editor has at least one active assignment. False
  // when every assignment was revoked — the dashboard renders a 'No
  // access' state instead of dividing by zero.
  hasAccess?: boolean;
  // Timestamp the underlying counter was last updated (HUC-58). The
  // dashboard surfaces a "stale" badge if older than 24 h so admins
  // can see if the hourly backfill is keeping up. The previous
  // `truncated` flag was removed when the bounded scan was replaced
  // with a constant-time counter read.
  lastUpdatedAt?: number | null;
  // True when the counter is a "needs reconciliation" placeholder
  // (lastUpdatedAt === 0), written by the inline seed when the
  // aggregate scan could not complete. The next cron pass overwrites
  // with the real aggregate + real timestamp.
  isRefreshing?: boolean;
  // Pre-computed staleness flag (server-side Date.now() comparison).
  // Keeps `StorageUsage` a pure function of props. Distinct from
  // `isRefreshing`: this fires for long-quiescent counters that the
  // backfill hasn't updated in >24h AND have usage to track.
  isStale?: boolean;
}

export interface UploadInitiateResponse {
  fileId: string;
  uploadId: string;
  key: string;
  partSize: number;
  partCount: number;
  presignedUrls: string[];
}

export interface CostData {
  month: string;
  b2StorageCost: number;
  b2DownloadCost: number;
  b2ApiCost: number;
  s3StorageCost: number;
  s3RetrievalCost: number;
  totalCost: number;
}

export interface CostResponse {
  /**
   * `null` when no cost record has been recorded for the current
   * month. Callers must render an explicit "not measured" state —
   * never coerce this to `$0.00`.
   */
  currentMonth: CostData | null;
  historical: CostData[];
}

export interface AdminStats {
  totalInstructors: number;
  totalFiles: number;
  totalBytes: number;
  activeFiles: number;
  activeBytes: number;
}

export interface InstructorOption {
  id: string;
  name: string | null;
  email: string;
  /**
   * True for retired accounts. They stay in the list so file rows can still
   * resolve a display name, but pickers must hide them.
   */
  isDeleted?: boolean;
}

export interface FileListResponse {
  files: FileItem[];
  pagination: { cursor: number | null; hasMore: boolean };
}

export interface BulkDownloadStatus {
  jobId: string;
  status: "pending" | "processing" | "completed" | "failed";
  fileCount: number;
  chunkCount: number;
  completedChunks: number;
  downloadUrl?: string;
  downloadUrls?: string[];
  error?: string;
  createdAt: number;
  expiresAt?: number;
  totalBytes?: number;
}

export interface HdInvitation {
  id: string;
  email: string;
  role: PersistedUserRole;
  status: "pending" | "accepted" | "expired" | "cancelled";
  clerkInvitationId: string | null;
  invitedByUserId: string;
  expiresAt: number;
  createdAt: number;
}

export interface InvitationListResponse {
  items: HdInvitation[];
  total: number;
}

export interface InvitationStats {
  total: number;
  pending: number;
  accepted: number;
  expired: number;
  cancelled: number;
}

// Read-side: matches what Convex currently persists for `hdInvitations.role`
// and `users.role`. Includes the legacy "student" literal so existing rows
// keep rendering in admin views after the student role was dropped from
// the write-side union (`UserRole`).
export type PersistedUserRole = "student" | "instructor" | "admin" | "video_editor";

// Write-side: roles the application accepts on role-update, invitation
// creation, and other write paths. The "student" literal is rejected at the
// API boundary; legacy persisted rows are displayed but cannot be edited
// back to "student".
export const USER_ROLES = ["instructor", "admin", "video_editor"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export function isUserRole(role: unknown): role is UserRole {
  return typeof role === "string" && (USER_ROLES as readonly string[]).includes(role);
}

export const ROLE_DISPLAY_LABELS: Record<PersistedUserRole, string> = {
  student: "Student (legacy)",
  instructor: "Instructor",
  admin: "Admin",
  video_editor: "Video Editor",
};

// Soft warning threshold for bulk download selection. The server is
// authoritative and will chunk large selections automatically.
export const BULK_DOWNLOAD_SOFT_WARNING = 100;

// Hard selection limit enforced at the API to keep request payloads and
// Convex reads bounded. The server will chunk everything below this cap.
export const BULK_DOWNLOAD_HARD_LIMIT = 1000;

export interface ListFilesParams {
  instructorId?: string;
  uploadedById?: string;
  status?: string;
  search?: string;
  cursor?: number;
  limit?: number;
  // Admin-only triage filter: only files with no instructor assigned.
  unassigned?: boolean;
}

export interface ApiErrorOptions {
  status: number;
  code?: string;
  retryable?: boolean;
  details?: unknown;
}

/**
 * Structured API failure. `code` is a machine-readable marker set by the route
 * (e.g. `turnstile-verification-failed`) and `retryable` says whether a retry
 * with fresh input can succeed (e.g. a new Turnstile token).
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(message: string, options: ApiErrorOptions) {
    super(message);
    this.name = "ApiError";
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable === true;
    this.details = options.details;
  }
}

async function fetchApi<T>(
  endpoint: string,
  options?: RequestInit
): Promise<T> {
  const response = await fetch(withDriveBasePath(endpoint), {
    ...options,
    headers: {
      ...options?.headers,
    },
  });

  if (!response.ok) {
    const error = (await response.json().catch(() => ({
      error: "Request failed",
    }))) as {
      error?: string;
      code?: string;
      retryable?: boolean;
      details?: unknown;
    };
    const code = error.code ? ` [${error.code}]` : "";
    const details = error.details ? ` ${JSON.stringify(error.details)}` : "";
    throw new ApiError(
      (error.error || `HTTP ${response.status}`) + code + details,
      {
        status: response.status,
        code: error.code,
        retryable: error.retryable === true,
        details: error.details,
      }
    );
  }

  return response.json();
}

export async function listFilesWithParams(
  params: ListFilesParams = {}
): Promise<FileListResponse> {
  const searchParams = new URLSearchParams();
  if (params.unassigned) searchParams.set("unassigned", "true");
  if (params.instructorId && !params.unassigned) searchParams.set("instructorId", params.instructorId);
  if (params.uploadedById) searchParams.set("uploadedById", params.uploadedById);
  if (params.status) searchParams.set("status", params.status);
  if (params.search) searchParams.set("search", params.search);
  if (params.cursor !== undefined) searchParams.set("cursor", String(params.cursor));
  if (params.limit !== undefined) searchParams.set("limit", String(params.limit));

  const query = searchParams.toString();
  return fetchApi<FileListResponse>(`/api/files${query ? `?${query}` : ""}`);
}

export async function getAdminStats(): Promise<AdminStats> {
  return fetchApi<AdminStats>("/api/admin/stats");
}

/**
 * Every user with role "instructor", including legacy profile-less and
 * retired (deleted) rows. Use for display names on files that may already
 * point at one of them; filter on `isDeleted` before building a picker.
 */
export async function getAdminInstructors(): Promise<InstructorOption[]> {
  const data = await fetchApi<{ instructors: InstructorOption[] }>("/api/admin/instructors");
  return data.instructors;
}

/**
 * Only instructors the assignment mutation accepts (active user +
 * active `instructors` profile). Use for assignment dropdowns.
 */
export async function getAssignableInstructors(): Promise<InstructorOption[]> {
  const data = await fetchApi<{ instructors: InstructorOption[] }>(
    "/api/admin/instructors?assignable=true"
  );
  return data.instructors;
}

export async function getStorageUsage(): Promise<StorageUsage> {
  return fetchApi<StorageUsage>("/api/storage-usage");
}

export async function initiateUpload(
  filename: string,
  contentType: string,
  size: number,
  instructorId: string | undefined,
  turnstileToken: string,
  unassigned = false
): Promise<UploadInitiateResponse> {
  return fetchApi<UploadInitiateResponse>("/api/uploads/initiate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filename,
      contentType,
      size,
      // `instructorId` and `unassigned` are mutually exclusive; omit the
      // id entirely when uploading unassigned.
      instructorId: unassigned ? undefined : instructorId,
      unassigned: unassigned || undefined,
      turnstileToken,
    }),
  });
}

export async function completeUpload(
  fileId: string,
  uploadId: string,
  key: string,
  parts: Array<{ partNumber: number; etag?: string }>
): Promise<void> {
  await fetchApi("/api/uploads/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileId, uploadId, key, parts }),
  });
}

export async function abortUpload(fileId: string, uploadId: string): Promise<void> {
  await fetchApi("/api/uploads/abort", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileId, uploadId }),
  });
}

export async function deleteFile(fileId: string): Promise<void> {
  await fetchApi(`/api/files/${fileId}`, {
    method: "DELETE",
  });
}

export async function restoreFile(fileId: string): Promise<void> {
  await fetchApi<{ success?: boolean; error?: string }>(
    `/api/files/${fileId}`,
    { method: "POST" }
  );
}

export async function hardDeleteFile(fileId: string): Promise<void> {
  await fetchApi(`/api/files/${fileId}/hard`, {
    method: "DELETE",
  });
}

/**
 * Admin triage: assign, reassign, or unassign (`null`) an upload's
 * instructor. The storage key is never rewritten.
 */
export async function assignFileInstructor(
  fileId: string,
  instructorId: string | null
): Promise<{
  success: boolean;
  action: "assigned" | "unassigned" | "noop";
}> {
  return fetchApi<{
    success: boolean;
    action: "assigned" | "unassigned" | "noop";
  }>(`/api/admin/files/${encodeURIComponent(fileId)}/assign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instructorId }),
  });
}

export async function getStreamUrl(fileId: string, expiresIn?: number): Promise<string> {
  const params = expiresIn ? `?expiresIn=${expiresIn}` : "";
  const data = await fetchApi<{ url: string }>(`/api/files/${fileId}/stream${params}`);
  return data.url;
}

export async function getDownloadUrl(fileId: string): Promise<string> {
  const data = await fetchApi<{ url: string }>(`/api/download/${fileId}`);
  return data.url;
}

export async function getCosts(): Promise<CostResponse> {
  return fetchApi<CostResponse>("/api/costs");
}

export async function requestBulkDownload(fileIds: string[]): Promise<{ jobId: string }> {
  return fetchApi<{ jobId: string }>("/api/files/bulk-download", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileIds }),
  });
}

export async function getBulkDownloadStatus(jobId: string): Promise<BulkDownloadStatus> {
  return fetchApi<BulkDownloadStatus>(`/api/files/bulk-download/${jobId}`);
}

export async function listHdInvitations(): Promise<InvitationListResponse> {
  return fetchApi<InvitationListResponse>("/api/admin/invitations");
}

export async function createHdInvitation(
  email: string,
  role: UserRole,
  expiresInDays?: number
): Promise<{ invitationId: string }> {
  return fetchApi<{ invitationId: string }>("/api/admin/invitations/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, role, expiresInDays }),
  });
}

export async function cancelHdInvitation(invitationId: string): Promise<{ success: boolean }> {
  return fetchApi<{ success: boolean }>("/api/admin/invitations/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invitationId }),
  });
}

export async function deleteHdInvitation(invitationId: string): Promise<{ success: boolean }> {
  return fetchApi<{ success: boolean }>("/api/admin/invitations/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invitationId }),
  });
}

export async function resendHdInvitation(invitationId: string, expiresInDays?: number): Promise<{ success: boolean; newExpiresAt: number }> {
  return fetchApi<{ success: boolean; newExpiresAt: number }>("/api/admin/invitations/resend", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invitationId, expiresInDays }),
  });
}

export interface AdminUser {
  _id: string;
  userId: string;
  email: string;
  firstName?: string;
  lastName?: string;
  role: PersistedUserRole;
  timeZone?: string;
  clerkId: string;
  createdAt: number;
  deletedAt?: number;
  deletedBy?: string;
}

export interface DeletedUser extends AdminUser {
  deletedAt: number;
  deletedBy: string;
}

export interface UsersListResponse {
  active: AdminUser[];
  deleted: DeletedUser[];
  activeContinueCursor: string;
  deletedContinueCursor: string;
  activeIsDone: boolean;
  deletedIsDone: boolean;
  /**
   * Canonical `users.userId` of the signed-in admin. The Clerk session
   * subject can be the linked `clerkId` (separate drive Clerk app), so the
   * client must not compare rows against the subject directly.
   */
  callerUserId: string;
}

export interface UserWithFiles {
  user: AdminUser;
  files: {
    total: number;
    active: number;
    totalBytes: number;
    activeBytes: number;
  };
}

export async function getAdminUsers(params?: {
  activeCursor?: string | null;
  deletedCursor?: string | null;
}): Promise<UsersListResponse> {
  const searchParams = new URLSearchParams();
  if (params?.activeCursor) searchParams.set("activeCursor", params.activeCursor);
  if (params?.deletedCursor) searchParams.set("deletedCursor", params.deletedCursor);
  const query = searchParams.toString();
  return fetchApi<UsersListResponse>(`/api/admin/users${query ? `?${query}` : ""}`);
}

export async function updateUserRole(userId: string, role: UserRole): Promise<{ success: boolean; user: AdminUser }> {
  return fetchApi<{ success: boolean; user: AdminUser }>(`/api/admin/users/${userId}/role`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role }),
  });
}

export async function softDeleteUser(userId: string): Promise<{
  success: boolean;
  userId: string;
  filesCount: number;
  activeFilesCount: number;
}> {
  return fetchApi(`/api/admin/users/${userId}/soft-delete`, {
    method: "POST",
  });
}

export async function restoreUser(userId: string): Promise<{ success: boolean; userId: string }> {
  return fetchApi(`/api/admin/users/${userId}/restore`, {
    method: "POST",
  });
}

export async function hardDeleteUser(userId: string): Promise<{
  success: boolean;
  userId: string;
  filesQueued: number;
  totalBytes: number;
}> {
  return fetchApi(`/api/admin/users/${userId}/hard-delete`, {
    method: "POST",
  });
}

export interface OrphanedFile {
  key: string;
  size: number;
  lastModified: string;
}

export interface OrphanedFilesResponse {
  files: OrphanedFile[];
  totalCount: number;
  totalBytes: number;
}

export async function getOrphanedFiles(): Promise<OrphanedFilesResponse> {
  return fetchApi<OrphanedFilesResponse>("/api/admin/storage/orphaned-files");
}

export async function cleanupOrphanedFiles(keys: string[]): Promise<{
  success: boolean;
  deleted: number;
  failed: number;
  total: number;
  errors?: string[];
}> {
  return fetchApi("/api/admin/storage/orphaned-files/cleanup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keys }),
  });
}

export type ShareExpiryDays = 7 | 30 | 365 | 3650 | "never";

export interface HdShareLink {
  id: string;
  token: string;
  uploadId: string;
  uploadOriginalName: string | null;
  uploadContentType: string | null;
  uploadSize: number | null;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  label: string | null;
  isActive: boolean;
  accessCount: number;
}

export interface HdShareLinkListResponse {
  items: HdShareLink[];
}

export async function listMyShares(): Promise<HdShareLinkListResponse> {
  return fetchApi<HdShareLinkListResponse>("/api/shares");
}

export async function createShare(
  uploadId: string,
  options?: { label?: string; expiresInDays?: ShareExpiryDays }
): Promise<{ shareId: string; token: string; url: string; expiresAt: number | null }> {
  return fetchApi("/api/shares", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      uploadId,
      label: options?.label,
      expiresInDays: options?.expiresInDays ?? 30,
    }),
  });
}

export async function revokeShare(token: string): Promise<{ success: boolean }> {
  return fetchApi(`/api/shares/${encodeURIComponent(token)}`, {
    method: "DELETE",
  });
}

export async function extendShare(
  token: string,
  expiresInDays: ShareExpiryDays
): Promise<{ success: boolean; shareId: string; expiresAt: number | null }> {
  return fetchApi(`/api/shares/${encodeURIComponent(token)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expiresInDays }),
  });
}

export interface VideoEditorAssignmentRow {
  _id: string;
  videoEditorId: string;
  // Open assignment when undefined: video editor can upload to any instructor.
  instructorId?: string;
  assignedAt?: number;
  assignedBy?: string;
  storageQuotaBytes?: number;
}

export interface InstructorInfo {
  userId: string;
  email: string;
  firstName?: string;
  lastName?: string;
}

export interface VideoEditorAssignmentWithStorage {
  assignment: VideoEditorAssignmentRow;
  instructor: InstructorInfo | null;
  usedBytes: number;
  fileCount: number;
}

export interface VideoEditorWithAssignments {
  editor: AdminUser;
  assignments: VideoEditorAssignmentWithStorage[];
}

export interface VideoEditorsResponse {
  editors: VideoEditorWithAssignments[];
}

export async function getVideoEditors(): Promise<VideoEditorsResponse> {
  return fetchApi<VideoEditorsResponse>("/api/admin/video-editors");
}

export async function updateVideoEditorAssignmentQuota(
  videoEditorId: string,
  instructorId: string,
  storageQuotaBytes?: number | null
): Promise<{ success: boolean }> {
  return fetchApi<{ success: boolean }>("/api/admin/video-editors/assignments", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      videoEditorId,
      instructorId,
      storageQuotaBytes,
    }),
  });
}

export async function createVideoEditorAssignment(
  videoEditorId: string,
  instructorId?: string
): Promise<{ success: boolean; action: "created" | "exists"; id: string }> {
  return fetchApi<{ success: boolean; action: "created" | "exists"; id: string }>("/api/admin/video-editors/assignments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoEditorId, instructorId }),
  });
}

export async function removeVideoEditorOpenAssignment(
  videoEditorId: string
): Promise<{ success: boolean; action: "deleted" | "not_found" }> {
  return fetchApi<{ success: boolean; action: "deleted" | "not_found" }>(`/api/admin/video-editors/${videoEditorId}/open-assignment`, {
    method: "DELETE",
  });
}