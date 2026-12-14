import { afterEach, describe, expect, it } from "vitest";
import { getB2CredentialsForBucket } from "./client";

const keys = [
  "B2_KEY_ID",
  "B2_APPLICATION_KEY",
  "WORKSPACE_STORAGE_BUCKET_NAME",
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
      WORKSPACE_B2_KEY_ID: "ws-id",
      WORKSPACE_B2_APPLICATION_KEY: "ws-secret",
    });
    expect(getB2CredentialsForBucket("workspace-bucket")).toEqual({
      accessKeyId: "ws-id",
      secretAccessKey: "ws-secret",
    });
  });

  it("falls back to the broad key when a scoped pair is absent", () => {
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

  it("uses the broad key for unrelated buckets", () => {
    setEnv({
      B2_KEY_ID: "broad-id",
      B2_APPLICATION_KEY: "broad-secret",
      RECORDINGS_BUCKET_NAME: "recordings-bucket",
      RECORDINGS_B2_KEY_ID: "rec-id",
      RECORDINGS_B2_APPLICATION_KEY: "rec-secret",
    });
    expect(getB2CredentialsForBucket("drive-bucket")).toEqual({
      accessKeyId: "broad-id",
      secretAccessKey: "broad-secret",
    });
  });
});
