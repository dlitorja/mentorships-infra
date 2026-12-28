import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function read(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativePath, import.meta.url)),
    "utf8"
  );
}

describe("log-redaction mirrored copies", () => {
  it("keeps platform, marketing, and edge helpers byte-identical", () => {
    const platform = read("./log-redaction.ts");
    expect(read("../../marketing/lib/log-redaction.ts")).toBe(platform);
    expect(read("../../edge-functions/src/lib/log-redaction.ts")).toBe(platform);
  });
});
