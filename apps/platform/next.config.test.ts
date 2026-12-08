import { afterEach, describe, expect, it, vi } from "vitest";

const originalTarget = process.env.VERCEL_TARGET_ENV;
const originalEnv = process.env.VERCEL_ENV;

async function loadHeaders() {
  vi.resetModules();
  const mod = await import("./next.config");
  return mod.default.headers?.();
}

afterEach(() => {
  if (originalTarget === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = originalTarget;
  if (originalEnv === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = originalEnv;
  vi.resetModules();
});

describe("staging noindex header", () => {
  it("adds X-Robots-Tag for the staging custom environment", async () => {
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_TARGET_ENV = "staging";

    await expect(loadHeaders()).resolves.toEqual([
      {
        source: "/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
    ]);
  });

  it("leaves production untouched", async () => {
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_TARGET_ENV = "production";

    await expect(loadHeaders()).resolves.toEqual([]);
  });

  it("leaves preview and local untouched", async () => {
    process.env.VERCEL_ENV = "preview";
    delete process.env.VERCEL_TARGET_ENV;

    await expect(loadHeaders()).resolves.toEqual([]);
  });
});
