import { describe, expect, it } from "vitest";
import { errorToContext } from "../../../apps/platform/lib/observability";

/**
 * A provider SDK failure carries its useful information on the error object
 * (`statusCode`, `code`, `result`, `debugId`). Logging only name/message/stack
 * is why a PayPal 422 reached Axiom with an empty message and no body.
 */
describe("errorToContext", () => {
  it("keeps provider code, status, and body", () => {
    const wrapped = Object.assign(new Error(""), {
      statusCode: 422,
      code: "INSTRUMENT_DECLINED",
      debugId: "debug-123",
      result: {
        name: "UNPROCESSABLE_ENTITY",
        message: "The requested action could not be performed.",
        debug_id: "debug-123",
        details: [{ issue: "INSTRUMENT_DECLINED" }],
      },
    });

    const context = errorToContext(wrapped);

    expect(context.statusCode).toBe(422);
    expect(context.code).toBe("INSTRUMENT_DECLINED");
    expect(context.debugId).toBe("debug-123");
    expect(context.result).toMatchObject({
      name: "UNPROCESSABLE_ENTITY",
      debug_id: "debug-123",
    });
  });

  it("drops sensitive properties", () => {
    const wrapped = Object.assign(new Error("boom"), {
      apiKey: "sk_live_should_not_appear",
      authorization: "Bearer secret",
      statusCode: 401,
    });

    const context = errorToContext(wrapped);

    expect(context.statusCode).toBe(401);
    expect(context).not.toHaveProperty("apiKey");
    expect(context).not.toHaveProperty("authorization");
    expect(JSON.stringify(context)).not.toContain("sk_live_should_not_appear");
  });

  it("drops secrets nested inside a provider payload", () => {
    const wrapped = Object.assign(new Error("boom"), {
      result: {
        debug_id: "debug-1",
        config: { headers: { Authorization: "Bearer secret", Accept: "json" } },
        request: { accessToken: "abc", url: "/v2/checkout/orders" },
      },
    });

    const context = errorToContext(wrapped);
    const serialized = JSON.stringify(context);

    expect(serialized).not.toContain("Bearer secret");
    expect(serialized).not.toContain("abc");
    expect(context.result).toMatchObject({
      debug_id: "debug-1",
      config: { headers: { Accept: "json" } },
    });
  });

  it("caps a very large provider body", () => {
    const wrapped = Object.assign(new Error("boom"), {
      result: { blob: "x".repeat(20_000) },
    });

    const context = errorToContext(wrapped);
    const serialized = JSON.stringify(context.result);

    expect(serialized.length).toBeLessThan(5_000);
    expect(serialized).toContain("truncated");
  });

  it("serializes an Error cause", () => {
    const cause = Object.assign(new Error("inner"), { statusCode: 502 });
    const wrapped = Object.assign(new Error("outer"), { cause });

    const context = errorToContext(wrapped);

    expect(context.cause).toMatchObject({
      name: "Error",
      message: "inner",
      statusCode: 502,
    });
  });
});
