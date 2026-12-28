/**
 * Server-to-server Convex HTTP helper for Huckleberry Drive. Mirrors the
 * platform helper: uses CONVEX_HTTP_KEY bearer auth and never logs/echoes the
 * key value.
 */
export async function convexServerCall<T>(
  path: string,
  body: unknown,
  parse: (value: unknown) => T
): Promise<T> {
  const explicit = process.env.CONVEX_URL ?? process.env.NEXT_PUBLIC_CONVEX_URL;
  const base = explicit
    ? explicit.replace(/\/+$/, "").replace(/\.convex\.cloud$/, ".convex.site")
    : "";
  if (!base) {
    throw new Error("CONVEX_URL (or NEXT_PUBLIC_CONVEX_URL) is not set");
  }
  const key = process.env.CONVEX_HTTP_KEY;
  if (!key) {
    throw new Error("CONVEX_HTTP_KEY is not set");
  }
  if (!path.startsWith("/")) {
    throw new Error("Convex HTTP path must start with /");
  }
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Convex HTTP ${path} failed with status ${response.status}`);
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new Error(`Convex HTTP ${path} returned a non-JSON body`);
  }
  return parse(raw);
}
