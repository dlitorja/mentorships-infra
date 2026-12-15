/**
 * B2 credential resolution for the Workspace Storage bucket
 * (`WORKSPACE_STORAGE_BUCKET_NAME`, default `mentorship-workspace-storage`).
 *
 * Mirrors `packages/storage/src/client.ts:getWorkspaceStorageB2Credentials`
 * — Convex's bundler does not resolve workspace packages, so the Convex
 * runtime cannot import `@mentorships/storage`. Keep the two in sync.
 *
 * Precedence:
 *   1. `WORKSPACE_STORAGE_B2_KEY_ID` + `WORKSPACE_STORAGE_B2_APPLICATION_KEY`
 *      (bucket-scoped workspace key; Bitwarden `mentorships-convex-workspace-prod`).
 *   2. Transitional fallback: `B2_KEY_ID` + `B2_APPLICATION_KEY` (the shared
 *      pair, which owns Drive's `huckleberry-drive-files` bucket). Only used
 *      while neither scoped var is set.
 *
 * A partially configured scoped pair (one var set, one missing) throws
 * instead of silently falling back to the shared key.
 *
 * REMOVE/FLAG: delete the fallback and require the scoped pair once
 * `WORKSPACE_STORAGE_B2_*` is provisioned in every Convex deployment
 * (staging + prod). See docs/runbooks/b2-credentials.md.
 */
export type WorkspaceStorageB2Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
};

export function getWorkspaceStorageB2Credentials(): WorkspaceStorageB2Credentials {
  const scopedId = process.env.WORKSPACE_STORAGE_B2_KEY_ID?.trim();
  const scopedKey = process.env.WORKSPACE_STORAGE_B2_APPLICATION_KEY?.trim();

  if (scopedId || scopedKey) {
    if (!scopedId || !scopedKey) {
      throw new Error(
        "Incomplete B2 scoped credentials for workspace storage: set both " +
          "WORKSPACE_STORAGE_B2_KEY_ID and WORKSPACE_STORAGE_B2_APPLICATION_KEY, " +
          "or unset both to fall back to the shared B2_KEY_ID / B2_APPLICATION_KEY pair."
      );
    }
    return { accessKeyId: scopedId, secretAccessKey: scopedKey };
  }

  const sharedId = process.env.B2_KEY_ID;
  const sharedKey = process.env.B2_APPLICATION_KEY;
  if (!sharedId || !sharedKey) {
    throw new Error(
      "Missing B2 credentials: B2_KEY_ID and B2_APPLICATION_KEY must be set " +
        "(or set WORKSPACE_STORAGE_B2_KEY_ID and WORKSPACE_STORAGE_B2_APPLICATION_KEY " +
        "for the workspace storage bucket)"
    );
  }
  return { accessKeyId: sharedId, secretAccessKey: sharedKey };
}
