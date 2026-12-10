import { describe, expect, it } from "vitest";
import { driveClerkProviderProps } from "../clerk-urls";

describe("driveClerkProviderProps", () => {
  it("prefixes every Clerk path with the zone basePath", () => {
    // Clerk uses these for its own route matching and history navigation, which
    // ignore Next's basePath. Reverting any value to a root-relative path makes
    // the sign-in page blank or the post-auth redirect land on a 404.
    expect(driveClerkProviderProps).toEqual({
      signInUrl: "/drive/sign-in",
      signUpUrl: "/drive/sign-up",
      signInFallbackRedirectUrl: "/drive/dashboard",
      signUpFallbackRedirectUrl: "/drive/dashboard",
    });
  });
});
