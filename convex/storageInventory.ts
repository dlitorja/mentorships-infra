import { v } from "convex/values";
import { internalAction, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";

/**
 * Read-only inventory used by the Convex Storage → B2 backup job.
 *
 * The job needs two things before it downloads anything: every blob in
 * the `_storage` system table (id, sha256, size, content type, age) and
 * every document/field that points at one. Computing the reference map
 * once keeps the daily job to a single Convex round trip instead of a
 * per-blob scan.
 *
 * The mapped tables are exactly the tables whose storage ids are still
 * read by the app:
 *   - instructors (profile image + portfolio array)
 *   - studentResults (result image)
 *   - instructorResources, workspaceMessages, workspaceImages,
 *     workspaceNoteComments (workspace file/image storage)
 *   - fileUploads (the upload ledger used by the retention crons)
 *   - studentOnboardingSubmissions / studentOnboardingUploadRecords
 *
 * Chat messages and note bodies can also embed a Convex storage URL in
 * text (`.../api/storage/<id>`). Those references are recorded with
 * kind `"url"` so the restore remap rewrites the stored URL too.
 *
 * This module is intentionally read-only. Deletion stays a separate,
 * explicitly approved operation.
 */

export interface StorageReference {
  storageId: string;
  table: string;
  documentId: string;
  field: string;
  kind: "id" | "array" | "url";
  arrayIndex?: number;
}

interface ReferencePage {
  refs: StorageReference[];
  cursor: string | null;
}

const REFERENCE_TABLES = [
  "instructors",
  "studentResults",
  "instructorResources",
  "workspaceMessages",
  "workspaceImages",
  "workspaceNoteComments",
  "workspaceNotes",
  "fileUploads",
  "studentOnboardingSubmissions",
  "studentOnboardingUploadRecords",
] as const;

const REFERENCE_TABLE_SET = new Set<string>(REFERENCE_TABLES);

const STORAGE_URL_ID_RE = /\/api\/storage\/([A-Za-z0-9]+)/g;

function storageIdRef(
  storageId: string,
  table: string,
  documentId: string,
  field: string,
  kind: "id" | "array",
  arrayIndex?: number
): StorageReference {
  return { storageId, table, documentId, field, kind, arrayIndex };
}

function extractStorageUrlRefs(
  table: string,
  documentId: string,
  field: string,
  text: string | undefined,
  arrayIndex?: number
): StorageReference[] {
  if (!text || !text.includes("/api/storage/")) return [];
  const refs: StorageReference[] = [];
  for (const match of text.matchAll(STORAGE_URL_ID_RE)) {
    const storageId = match[1];
    if (!storageId) continue;
    refs.push({
      storageId,
      table,
      documentId,
      field,
      kind: "url",
      ...(arrayIndex === undefined ? {} : { arrayIndex }),
    });
  }
  return refs;
}

function instructorRefs(doc: Doc<"instructors">): StorageReference[] {
  const refs: StorageReference[] = [];
  if (doc.profileImageStorageId) {
    refs.push(
      storageIdRef(
        doc.profileImageStorageId,
        "instructors",
        doc._id,
        "profileImageStorageId",
        "id"
      )
    );
  }
  doc.portfolioImageStorageIds?.forEach((storageId, index) => {
    if (storageId) {
      refs.push(
        storageIdRef(
          storageId,
          "instructors",
          doc._id,
          "portfolioImageStorageIds",
          "array",
          index
        )
      );
    }
  });
  refs.push(
    ...extractStorageUrlRefs(
      "instructors",
      doc._id,
      "profileImageUrl",
      doc.profileImageUrl
    )
  );
  doc.portfolioImages?.forEach((url, index) => {
    refs.push(
      ...extractStorageUrlRefs(
        "instructors",
        doc._id,
        "portfolioImages",
        url,
        index
      )
    );
  });
  return refs;
}

function paginationResult<T>(
  page: { page: T[]; isDone: boolean; continueCursor: string }
): { rows: T[]; cursor: string | null } {
  return {
    rows: page.page,
    cursor: page.isDone ? null : page.continueCursor,
  };
}

export const listStorageBlobsPage = internalQuery({
  args: {
    limit: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(Math.floor(args.limit), 1), 200);
    const page = await ctx.db.system.query("_storage").paginate({
      numItems: limit,
      cursor: args.cursor,
    });
    return {
      rows: page.page.map((doc) => ({
        storageId: doc._id,
        sha256: doc.sha256,
        size: doc.size,
        contentType: doc.contentType,
        createdAt: doc._creationTime,
      })),
      cursor: page.isDone ? null : page.continueCursor,
    };
  },
});

/**
 * One page of references from a single table. Keeping the switch typed
 * (rather than a dynamic table name) preserves the generated document
 * types and lets Convex codegen check every field access.
 */
export const listReferencePage = internalQuery({
  args: {
    table: v.string(),
    limit: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args): Promise<ReferencePage> => {
    if (!REFERENCE_TABLE_SET.has(args.table)) {
      throw new Error(`Unknown reference table: ${args.table}`);
    }
    const limit = Math.min(Math.max(Math.floor(args.limit), 1), 200);

    switch (args.table) {
      case "instructors": {
        const page = paginationResult(
          await ctx.db.query("instructors").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        return { refs: page.rows.flatMap(instructorRefs), cursor: page.cursor };
      }
      case "studentResults": {
        const page = paginationResult(
          await ctx.db.query("studentResults").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        const refs: StorageReference[] = [];
        for (const doc of page.rows) {
          if (doc.imageStorageId) {
            refs.push(
              storageIdRef(
                doc.imageStorageId,
                "studentResults",
                doc._id,
                "imageStorageId",
                "id"
              )
            );
          }
          refs.push(
            ...extractStorageUrlRefs(
              "studentResults",
              doc._id,
              "imageUrl",
              doc.imageUrl
            )
          );
        }
        return { refs, cursor: page.cursor };
      }
      case "instructorResources": {
        const page = paginationResult(
          await ctx.db.query("instructorResources").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        const refs: StorageReference[] = [];
        for (const doc of page.rows) {
          if (doc.storageId) {
            refs.push(
              storageIdRef(
                doc.storageId,
                "instructorResources",
                doc._id,
                "storageId",
                "id"
              )
            );
          }
        }
        return { refs, cursor: page.cursor };
      }
      case "workspaceMessages": {
        const page = paginationResult(
          await ctx.db.query("workspaceMessages").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        const refs: StorageReference[] = [];
        for (const doc of page.rows) {
          if (doc.storageId) {
            refs.push(
              storageIdRef(
                doc.storageId,
                "workspaceMessages",
                doc._id,
                "storageId",
                "id"
              )
            );
          }
          refs.push(
            ...extractStorageUrlRefs(
              "workspaceMessages",
              doc._id,
              "content",
              doc.content
            )
          );
        }
        return { refs, cursor: page.cursor };
      }
      case "workspaceImages": {
        const page = paginationResult(
          await ctx.db.query("workspaceImages").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        const refs: StorageReference[] = [];
        for (const doc of page.rows) {
          if (doc.storageId) {
            refs.push(
              storageIdRef(
                doc.storageId,
                "workspaceImages",
                doc._id,
                "storageId",
                "id"
              )
            );
          }
          refs.push(
            ...extractStorageUrlRefs(
              "workspaceImages",
              doc._id,
              "imageUrl",
              doc.imageUrl
            )
          );
        }
        return { refs, cursor: page.cursor };
      }
      case "workspaceNoteComments": {
        const page = paginationResult(
          await ctx.db.query("workspaceNoteComments").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        const refs: StorageReference[] = [];
        for (const doc of page.rows) {
          if (doc.storageId) {
            refs.push(
              storageIdRef(
                doc.storageId,
                "workspaceNoteComments",
                doc._id,
                "storageId",
                "id"
              )
            );
          }
          refs.push(
            ...extractStorageUrlRefs(
              "workspaceNoteComments",
              doc._id,
              "content",
              doc.content
            )
          );
        }
        return { refs, cursor: page.cursor };
      }
      case "workspaceNotes": {
        const page = paginationResult(
          await ctx.db.query("workspaceNotes").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        const refs: StorageReference[] = [];
        for (const doc of page.rows) {
          refs.push(
            ...extractStorageUrlRefs(
              "workspaceNotes",
              doc._id,
              "content",
              doc.content
            )
          );
        }
        return { refs, cursor: page.cursor };
      }
      case "fileUploads": {
        const page = paginationResult(
          await ctx.db.query("fileUploads").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        const refs: StorageReference[] = [];
        for (const doc of page.rows) {
          if (doc.storageId) {
            refs.push(
              storageIdRef(
                doc.storageId,
                "fileUploads",
                doc._id,
                "storageId",
                "id"
              )
            );
          }
        }
        return { refs, cursor: page.cursor };
      }
      case "studentOnboardingSubmissions": {
        const page = paginationResult(
          await ctx.db.query("studentOnboardingSubmissions").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        const refs: StorageReference[] = [];
        for (const doc of page.rows) {
          doc.imageStorageIds?.forEach((storageId, index) => {
            if (storageId) {
              refs.push(
                storageIdRef(
                  storageId,
                  "studentOnboardingSubmissions",
                  doc._id,
                  "imageStorageIds",
                  "array",
                  index
                )
              );
            }
          });
        }
        return { refs, cursor: page.cursor };
      }
      case "studentOnboardingUploadRecords": {
        const page = paginationResult(
          await ctx.db.query("studentOnboardingUploadRecords").paginate({
            numItems: limit,
            cursor: args.cursor,
          })
        );
        const refs: StorageReference[] = [];
        for (const doc of page.rows) {
          doc.storageIds.forEach((storageId, index) => {
            if (storageId) {
              refs.push(
                storageIdRef(
                  storageId,
                  "studentOnboardingUploadRecords",
                  doc._id,
                  "storageIds",
                  "array",
                  index
                )
              );
            }
          });
        }
        return { refs, cursor: page.cursor };
      }
      default:
        throw new Error(`Unknown reference table: ${args.table}`);
    }
  },
});

export interface InventoryBlob {
  storageId: string;
  sha256: string;
  size: number;
  contentType?: string;
  createdAt: number;
  url: string | null;
  references: StorageReference[];
}

function referenceKey(reference: StorageReference): string {
  return [
    reference.table,
    reference.documentId,
    reference.field,
    reference.kind,
    reference.arrayIndex ?? "",
  ].join("|");
}

/**
 * Convex-test appends `_storage` to ids returned by `ctx.storage.store`,
 * while a stored `/api/storage/<id>` URL contains the bare id. Production
 * ids have no suffix, so stripping it only for comparison is safe and
 * keeps the inventory correct in tests.
 */
function storageIdKey(storageId: string): string {
  return storageId.endsWith("_storage")
    ? storageId.slice(0, -"_storage".length)
    : storageId;
}

/**
 * Full inventory returned to the Trigger.dev backup task. The action
 * pages both the system table and each referencing table so it does not
 * hit a single-query read limit as storage grows.
 */
export const buildStorageInventory = internalAction({
  args: {
    blobPageSize: v.optional(v.number()),
    referencePageSize: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{
    generatedAt: number;
    blobs: InventoryBlob[];
  }> => {
    const referencePageSize = Math.min(
      Math.max(Math.floor(args.referencePageSize ?? 100), 1),
      200
    );
    const blobPageSize = Math.min(
      Math.max(Math.floor(args.blobPageSize ?? 100), 1),
      200
    );

    const refsByStorageId = new Map<string, StorageReference[]>();
    const seenRefs = new Set<string>();

    for (const table of REFERENCE_TABLES) {
      let cursor: string | null = null;
      do {
        const page: ReferencePage = await ctx.runQuery(
          internal.storageInventory.listReferencePage,
          { table, limit: referencePageSize, cursor }
        );
        for (const reference of page.refs) {
          const idKey = storageIdKey(reference.storageId);
          const key = `${idKey}|${referenceKey(reference)}`;
          if (seenRefs.has(key)) continue;
          seenRefs.add(key);
          const list = refsByStorageId.get(idKey) ?? [];
          list.push({
            storageId: reference.storageId,
            table: reference.table,
            documentId: reference.documentId,
            field: reference.field,
            kind: reference.kind,
            ...(reference.arrayIndex === undefined
              ? {}
              : { arrayIndex: reference.arrayIndex }),
          });
          refsByStorageId.set(idKey, list);
        }
        cursor = page.cursor;
      } while (cursor !== null);
    }

    const blobs: InventoryBlob[] = [];
    let cursor: string | null = null;
    do {
      const page: {
        rows: Array<{
          storageId: string;
          sha256: string;
          size: number;
          contentType?: string;
          createdAt: number;
        }>;
        cursor: string | null;
      } = await ctx.runQuery(internal.storageInventory.listStorageBlobsPage, {
        limit: blobPageSize,
        cursor,
      });
      // Resolve URLs in small batches so a large deployment does not
      // serialize thousands of storage reads.
      for (let index = 0; index < page.rows.length; index += 25) {
        const batch = page.rows.slice(index, index + 25);
        const urls = await Promise.all(
          batch.map((row) =>
            ctx.storage.getUrl(row.storageId as Id<"_storage">)
          )
        );
        batch.forEach((row, batchIndex) => {
          blobs.push({
            storageId: row.storageId,
            sha256: row.sha256,
            size: row.size,
            contentType: row.contentType,
            createdAt: row.createdAt,
            url: urls[batchIndex] ?? null,
            references:
              refsByStorageId.get(storageIdKey(row.storageId)) ?? [],
          });
        });
      }
      cursor = page.cursor;
    } while (cursor !== null);

    return { generatedAt: Date.now(), blobs };
  },
});
