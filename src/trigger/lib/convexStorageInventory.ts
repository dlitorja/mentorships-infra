/**
 * Shared client for the Convex Storage inventory HTTP action.
 *
 * Both the daily backup and the weekly orphan report read the same
 * snapshot. Keeping the fetch here avoids two subtly different
 * `.convex.cloud` → `.convex.site` rewrites and two different auth
 * error messages.
 */

export interface ConvexStorageInventoryReference {
  storageId: string;
  table: string;
  documentId: string;
  field: string;
  kind: "id" | "array" | "url";
  arrayIndex?: number;
}

export interface ConvexStorageInventoryBlob {
  storageId: string;
  sha256: string;
  size: number;
  contentType?: string;
  createdAt: number;
  url: string | null;
  references: ConvexStorageInventoryReference[];
}

export interface ConvexStorageInventory {
  generatedAt: number;
  blobs: ConvexStorageInventoryBlob[];
}

export function getConvexSiteUrl(): string {
  return (
    process.env.CONVEX_SITE_URL ||
    process.env.NEXT_PUBLIC_CONVEX_URL ||
    process.env.CONVEX_CLOUD_URL ||
    process.env.CONVEX_DEPLOYMENT_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.convex\.cloud$/, ".convex.site");
}

export function getConvexCloudUrl(): string | undefined {
  const value =
    process.env.NEXT_PUBLIC_CONVEX_URL ||
    process.env.CONVEX_CLOUD_URL ||
    process.env.CONVEX_DEPLOYMENT_URL;
  return value?.trim() || undefined;
}

export function deploymentNameFromConvexUrl(
  url: string | undefined
): string {
  if (!url) {
    throw new Error(
      "NEXT_PUBLIC_CONVEX_URL is not set; cannot name the backup deployment"
    );
  }
  try {
    const host = new URL(url).hostname;
    const [deployment] = host.split(".");
    if (deployment) return deployment;
  } catch {
    // fall through
  }
  throw new Error(
    `NEXT_PUBLIC_CONVEX_URL "${url}" is not an absolute URL; cannot derive the deployment name`
  );
}

export async function fetchConvexStorageInventory(): Promise<ConvexStorageInventory> {
  const siteUrl = getConvexSiteUrl();
  const httpKey = process.env.CONVEX_HTTP_KEY?.trim();
  if (!siteUrl) {
    throw new Error(
      "CONVEX_SITE_URL / NEXT_PUBLIC_CONVEX_URL is not set; cannot read Convex Storage inventory"
    );
  }
  if (!httpKey) {
    throw new Error(
      "CONVEX_HTTP_KEY is not set; the storage inventory endpoint is authenticated"
    );
  }

  const response = await fetch(`${siteUrl}/storage-backup/inventory`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${httpKey}`,
      "Content-Type": "application/json",
    },
    body: "{}",
    signal: AbortSignal.timeout(120_000),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Convex Storage inventory failed: HTTP ${response.status}${
        body ? ` — ${body.slice(0, 500)}` : ""
      }`
    );
  }

  const payload = (await response.json()) as Partial<ConvexStorageInventory>;
  if (!Array.isArray(payload.blobs)) {
    throw new Error("Convex Storage inventory returned no blobs array");
  }

  return {
    generatedAt:
      typeof payload.generatedAt === "number" ? payload.generatedAt : Date.now(),
    blobs: payload.blobs,
  };
}
