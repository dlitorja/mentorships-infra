/**
 * B2 credential resolution for the Workspace Storage bucket
 * (`WORKSPACE_STORAGE_BUCKET_NAME`, default `mentorship-workspace-storage`).
 *
 * Mirrors `packages/storage/src/client.ts:getWorkspaceStorageB2Credentials`
 * — Convex's bundler does not resolve workspace packages, so the Convex
 * runtime cannot import `@mentorships/storage`. Keep the two in sync.
 *
 * Required credentials:
 *   `WORKSPACE_STORAGE_B2_KEY_ID` + `WORKSPACE_STORAGE_B2_APPLICATION_KEY`
 *   (bucket-scoped workspace key; Bitwarden `mentorships-convex-workspace-prod`).
 *
 * Both values must be set together. A missing or partially configured scoped
 * pair throws instead of falling back to the shared `B2_KEY_ID` /
 * `B2_APPLICATION_KEY` pair (which owns Drive's `huckleberry-drive-files`
 * bucket). See docs/runbooks/b2-credentials.md.
 */
export type WorkspaceStorageB2Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
};

export function getWorkspaceStorageB2Credentials(): WorkspaceStorageB2Credentials {
  const scopedId = process.env.WORKSPACE_STORAGE_B2_KEY_ID?.trim();
  const scopedKey = process.env.WORKSPACE_STORAGE_B2_APPLICATION_KEY?.trim();

  if (!scopedId || !scopedKey) {
    if (scopedId || scopedKey) {
      throw new Error(
        "Incomplete B2 scoped credentials for workspace storage: set both " +
          "WORKSPACE_STORAGE_B2_KEY_ID and WORKSPACE_STORAGE_B2_APPLICATION_KEY."
      );
    }
    throw new Error(
      "Missing B2 scoped credentials for workspace storage: set both " +
        "WORKSPACE_STORAGE_B2_KEY_ID and WORKSPACE_STORAGE_B2_APPLICATION_KEY."
    );
  }
  return { accessKeyId: scopedId, secretAccessKey: scopedKey };
}
