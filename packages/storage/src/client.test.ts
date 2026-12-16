import { afterEach, describe, expect, it } from "vitest";
import {
  getB2CredentialsForBucket,
  getRecordingsB2Credentials,
  getWorkspaceStorageB2Credentials,
} from "./client";

const keys = [
  "B2_KEY_ID",
  "B2_APPLICATION_KEY",
  "B2_BUCKET_NAME",
  "WORKSPACE_STORAGE_BUCKET_NAME",
  "WORKSPACE_STORAGE_B2_KEY_ID",
  "WORKSPACE_STORAGE_B2_APPLICATION_KEY",
  "WORKSPACE_B2_KEY_ID",
  "WORKSPACE_B2_APPLICATION_KEY",
  "RECORDINGS_BUCKET_NAME",
  "RECORDINGS_B2_KEY_ID",
  "RECORDINGS_B2_APPLICATION_KEY",
] as const;
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

function setEnv(values: Partial<Record<(typeof keys)[number], string>>) {
  for (const key of keys) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
}

afterEach(() => {
  for (const key of keys) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key] as string;
  }
});

describe("getB2CredentialsForBucket", () => {
  it("selects the recordings key by bucket", () => {
    setEnv({
      B2_KEY_ID: "broad-id",
      B2_APPLICATION_KEY: "broad-secret",
      RECORDINGS_BUCKET_NAME: "recordings-bucket",
      RECORDINGS_B2_KEY_ID: "rec-id",
      RECORDINGS_B2_APPLICATION_KEY: "rec-secret",
    });
    expect(getB2CredentialsForBucket("recordings-bucket")).toEqual({
      accessKeyId: "rec-id",
      secretAccessKey: "rec-secret",
    });
  });

  it("selects the workspace key by bucket", () => {
    setEnv({
      B2_KEY_ID: "broad-id",
      B2_APPLICATION_KEY: "broad-secret",
      WORKSPACE_STORAGE_BUCKET_NAME: "workspace-bucket",
      WORKSPACE_STORAGE_B2_KEY_ID: "ws-id",
      WORKSPACE_STORAGE_B2_APPLICATION_KEY: "ws-secret",
    });
    expect(getB2CredentialsForBucket("workspace-bucket")).toEqual({
      accessKeyId: "ws-id",
      secretAccessKey: "ws-secret",
    });
  });

  it("falls back to the shared B2_* key when the workspace scoped pair is absent", () => {
    setEnv({
      B2_KEY_ID: "broad-id",
      B2_APPLICATION_KEY: "broad-secret",
      WORKSPACE_STORAGE_BUCKET_NAME: "workspace-bucket",
    });
    expect(getB2CredentialsForBucket("workspace-bucket")).toEqual({
      accessKeyId: "broad-id",
      secretAccessKey: "broad-secret",
    });
  });

  it("falls back to the shared B2_* key when the recordings scoped pair is absent", () => {
    setEnv({
      B2_KEY_ID: "broad-id",
      B2_APPLICATION_KEY: "broad-secret",
      RECORDINGS_BUCKET_NAME: "recordings-bucket",
    });
    expect(getB2CredentialsForBucket("recordings-bucket")).toEqual({
      accessKeyId: "broad-id",
      secretAccessKey: "broad-secret",
    });
  });

  it("keeps Drive on B2_* even when workspace and recordings scoped keys are set", () => {
    setEnv({
      B2_KEY_ID: "drive-id",
      B2_APPLICATION_KEY: "drive-secret",
      B2_BUCKET_NAME: "huckleberry-drive-files",
      WORKSPACE_STORAGE_BUCKET_NAME: "workspace-bucket",
      WORKSPACE_STORAGE_B2_KEY_ID: "ws-id",
      WORKSPACE_STORAGE_B2_APPLICATION_KEY: "ws-secret",
      RECORDINGS_BUCKET_NAME: "recordings-bucket",
      RECORDINGS_B2_KEY_ID: "rec-id",
      RECORDINGS_B2_APPLICATION_KEY: "rec-secret",
    });
    expect(getB2CredentialsForBucket("huckleberry-drive-files")).toEqual({
      accessKeyId: "drive-id",
      secretAccessKey: "drive-secret",
    });
    // No bucket passed (e.g. getB2Client() in bulk-download tasks) is Drive too.
    expect(getB2CredentialsForBucket()).toEqual({
      accessKeyId: "drive-id",
      secretAccessKey: "drive-secret",
    });
  });

  it("uses the shared B2_* key for unrelated buckets", () => {
    setEnv({
      B2_KEY_ID: "broad-id",
      B2_APPLICATION_KEY: "broad-secret",
      RECORDINGS_BUCKET_NAME: "recordings-bucket",
      RECORDINGS_B2_KEY_ID: "rec-id",
      RECORDINGS_B2_APPLICATION_KEY: "rec-secret",
      WORKSPACE_STORAGE_BUCKET_NAME: "workspace-bucket",
      WORKSPACE_STORAGE_B2_KEY_ID: "ws-id",
      WORKSPACE_STORAGE_B2_APPLICATION_KEY: "ws-secret",
    });
    expect(getB2CredentialsForBucket("some-other-bucket")).toEqual({
      accessKeyId: "broad-id",
      secretAccessKey: "broad-secret",
    });
  });

  it("throws when the workspace scoped pair is only half set", () => {
    setEnv({
      B2_KEY_ID: "broad-id",
      B2_APPLICATION_KEY: "broad-secret",
      WORKSPACE_STORAGE_BUCKET_NAME: "workspace-bucket",
      WORKSPACE_STORAGE_B2_KEY_ID: "ws-id",
    });
    expect(() => getB2CredentialsForBucket("workspace-bucket")).toThrow(
      /Incomplete B2 scoped credentials for workspace storage/
    );

    setEnv({
      B2_KEY_ID: "broad-id",
      B2_APPLICATION_KEY: "broad-secret",
      WORKSPACE_STORAGE_BUCKET_NAME: "workspace-bucket",
      WORKSPACE_STORAGE_B2_APPLICATION_KEY: "ws-secret",
    });
    expect(() => getB2CredentialsForBucket("workspace-bucket")).toThrow(
      /Incomplete B2 scoped credentials for workspace storage/
    );
  });

  it("does not use the legacy WORKSPACE_B2_* names", () => {
    setEnv({
      B2_KEY_ID: "broad-id",
      B2_APPLICATION_KEY: "broad-secret",
      WORKSPACE_STORAGE_BUCKET_NAME: "workspace-bucket",
      WORKSPACE_B2_KEY_ID: "legacy-id",
      WORKSPACE_B2_APPLICATION_KEY: "legacy-secret",
    });
    expect(getB2CredentialsForBucket("workspace-bucket")).toEqual({
      accessKeyId: "broad-id",
      secretAccessKey: "broad-secret",
    });
  });
});

describe("getWorkspaceStorageB2Credentials", () => {
  it("prefers WORKSPACE_STORAGE_B2_* over the shared B2_* pair", () => {
    setEnv({
      B2_KEY_ID: "drive-id",
      B2_APPLICATION_KEY: "drive-secret",
      WORKSPACE_STORAGE_B2_KEY_ID: "ws-id",
      WORKSPACE_STORAGE_B2_APPLICATION_KEY: "ws-secret",
    });
    expect(getWorkspaceStorageB2Credentials()).toEqual({
      accessKeyId: "ws-id",
      secretAccessKey: "ws-secret",
    });
  });

  it("falls back to the shared B2_* pair when workspace vars are absent", () => {
    setEnv({
      B2_KEY_ID: "drive-id",
      B2_APPLICATION_KEY: "drive-secret",
    });
    expect(getWorkspaceStorageB2Credentials()).toEqual({
      accessKeyId: "drive-id",
      secretAccessKey: "drive-secret",
    });
  });

  it("throws when no workspace or shared credentials are set", () => {
    setEnv({});
    expect(() => getWorkspaceStorageB2Credentials()).toThrow(
      /Missing B2 credentials/
    );
  });
});

describe("getRecordingsB2Credentials", () => {
  it("prefers RECORDINGS_B2_* and falls back to B2_*", () => {
    setEnv({
      B2_KEY_ID: "drive-id",
      B2_APPLICATION_KEY: "drive-secret",
      RECORDINGS_B2_KEY_ID: "rec-id",
      RECORDINGS_B2_APPLICATION_KEY: "rec-secret",
    });
    expect(getRecordingsB2Credentials()).toEqual({
      accessKeyId: "rec-id",
      secretAccessKey: "rec-secret",
    });

    setEnv({
      B2_KEY_ID: "drive-id",
      B2_APPLICATION_KEY: "drive-secret",
    });
    expect(getRecordingsB2Credentials()).toEqual({
      accessKeyId: "drive-id",
      secretAccessKey: "drive-secret",
    });
  });

  it("throws when the recordings scoped pair is only half set", () => {
    setEnv({
      B2_KEY_ID: "drive-id",
      B2_APPLICATION_KEY: "drive-secret",
      RECORDINGS_B2_KEY_ID: "rec-id",
    });
    expect(() => getRecordingsB2Credentials()).toThrow(
      /Incomplete B2 scoped credentials for recordings/
    );
  });
});
