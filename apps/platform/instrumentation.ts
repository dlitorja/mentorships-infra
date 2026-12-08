import { captureServerException } from "./lib/posthog-server";

/**
 * Next calls this for uncaught errors in Server Components, Route Handlers,
 * Server Actions, and proxy/middleware (where applicable). It runs on the
 * server only, so the PostHog Node SDK is safe to import here.
 */
export async function onRequestError(
  error: unknown,
  request: { path: string; method: string },
  context: {
    routerKind: "Pages Router" | "App Router";
    routePath: string;
    routeType: "render" | "route" | "action" | "proxy";
  }
): Promise<void> {
  await captureServerException(error, {
    path: request.path,
    method: request.method,
    routerKind: context.routerKind,
    routePath: context.routePath,
    routeType: context.routeType,
  });
}
