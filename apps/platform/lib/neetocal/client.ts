import { getNeetoCalConfig } from "./config";

/**
 * Thin server-side NeetoCal API client (P1 scaffold).
 *
 * B2 boundary: this client performs projection reads/writes only. It is never
 * used to decide whether a student may book; Convex makes that decision first.
 *
 * Secrets are sent in the `X-Api-Key` header and are never included in error
 * messages, logs, or thrown values.
 */

export class NeetoCalApiError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(message: string, status: number, path: string) {
    super(message);
    this.name = "NeetoCalApiError";
    this.status = status;
    this.path = path;
  }
}

export type NeetoCalQueryValue =
  | string
  | number
  | boolean
  | undefined
  | null
  | readonly (string | number)[];

export type NeetoCalFetchOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  query?: Record<string, NeetoCalQueryValue>;
  body?: unknown;
  timeoutMs?: number;
  maxAttempts?: number;
};

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 3;

function isRetryable(method: NeetoCalFetchOptions["method"], status: number): boolean {
  // B2: writes must not be replayed. Only GET (slot/status reads) is
  // idempotent enough to retry; a POST/PATCH/DELETE may have committed at the
  // vendor even when the response was lost.
  return method === "GET" && (status === 429 || status >= 500);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildUrl(baseUrl: string, path: string, query?: NeetoCalFetchOptions["query"]): string {
  const url = new URL(`${baseUrl}${path.startsWith("/") ? path : `/${path}`}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        // Repeated params (e.g. `emails[]=a&emails[]=b`) are required by
        // NeetoCal list endpoints; never join them into one comma value.
        for (const entry of value) {
          url.searchParams.append(key, String(entry));
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

/**
 * Calls the vendor API with a bounded retry policy. Retries only 429/5xx, and
 * only for idempotent reads or explicitly idempotent projection writes.
 */
export async function neetoFetch<T>(
  path: string,
  options: NeetoCalFetchOptions = {}
): Promise<T> {
  const config = getNeetoCalConfig();
  const method = options.method ?? "GET";
  const url = buildUrl(config.baseUrl, path, options.query);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError("maxAttempts must be a positive integer");
  }

  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method,
        headers: {
          "X-Api-Key": config.apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });

      if (!response.ok) {
        // Read a bounded body for the operator, but never echo the request
        // body or the API key.
        const text = await response.text().catch(() => "");
        const summary = text.length > 300 ? `${text.slice(0, 300)}…` : text;
        const error = new NeetoCalApiError(
          `NeetoCal ${method} ${path} failed with ${response.status}${
            summary ? `: ${summary}` : ""
          }`,
          response.status,
          path
        );

        if (attempt < maxAttempts && isRetryable(method, response.status)) {
          lastError = error;
          await sleep(250 * 2 ** (attempt - 1));
          continue;
        }
        throw error;
      }

      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof NeetoCalApiError) throw error;

      const aborted =
        error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
      const message = aborted
        ? `NeetoCal ${method} ${path} timed out after ${timeoutMs}ms`
        : `NeetoCal ${method} ${path} network error`;

      lastError = new NeetoCalApiError(message, aborted ? 504 : 502, path);

      if (attempt < maxAttempts && method === "GET") {
        await sleep(250 * 2 ** (attempt - 1));
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new NeetoCalApiError(`NeetoCal ${method} ${path} failed`, 502, path);
}
