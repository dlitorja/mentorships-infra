import { afterEach, describe, expect, it } from "vitest";
import { getWorkspaceStorageB2Credentials } from "./b2WorkspaceCredentials";

const keys = [
  "B2_KEY_ID",
  "B2_APPLICATION_KEY",
  "WORKSPACE_STORAGE_B2_KEY_ID",
  "WORKSPACE_STORAGE_B2_APPLICATION_KEY",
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

describe("getWorkspaceStorageB2Credentials", () => {
  it("prefers WORKSPACE_STORAGE_B2_* when set", () => {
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

  it("throws when only one of the scoped vars is set", () => {
    setEnv({
      B2_KEY_ID: "drive-id",
      B2_APPLICATION_KEY: "drive-secret",
      WORKSPACE_STORAGE_B2_KEY_ID: "ws-id",
    });
    expect(() => getWorkspaceStorageB2Credentials()).toThrow(
      /Incomplete B2 scoped credentials for workspace storage/
    );

    setEnv({
      B2_KEY_ID: "drive-id",
      B2_APPLICATION_KEY: "drive-secret",
      WORKSPACE_STORAGE_B2_APPLICATION_KEY: "ws-secret",
    });
    expect(() => getWorkspaceStorageB2Credentials()).toThrow(
      /Incomplete B2 scoped credentials for workspace storage/
    );
  });

  it("throws when neither workspace nor shared credentials are set", () => {
    setEnv({});
    expect(() => getWorkspaceStorageB2Credentials()).toThrow(
      /Missing B2 credentials/
    );
  });
});
