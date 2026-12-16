import { describe, expect, it } from "vitest";
import { getPortalBySlug, getAllPortals } from "./instructor-portals";

describe("instructor portals", () => {
  it("resolves Neil Gray's canonical course slug", () => {
    const portal = getPortalBySlug("neil-gray");
    expect(portal?.name).toBe("Neil Gray");
    expect(portal?.courses.length).toBeGreaterThan(0);
    expect(portal?.bundles.length).toBeGreaterThan(0);
  });

  it("resolves the artwithneil alias to the same portal", () => {
    expect(getPortalBySlug("artwithneil")).toEqual(getPortalBySlug("neil-gray"));
  });

  it("returns undefined for an unknown slug", () => {
    expect(getPortalBySlug("not-a-real-instructor")).toBeUndefined();
  });

  it("exposes the canonical portal slugs for static generation", () => {
    expect(getAllPortals().map((portal) => portal.slug)).toContain("neil-gray");
  });
});
