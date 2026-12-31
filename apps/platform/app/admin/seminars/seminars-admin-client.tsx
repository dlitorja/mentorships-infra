"use client";

import type { FormEvent, ReactElement } from "react";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";

const SeminarRowSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  hostName: z.string().nullable(),
  startAt: z.number(),
  endAt: z.number().nullable(),
  timezone: z.string().nullable(),
  capacity: z.number(),
  status: z.enum(["draft", "published", "canceled"]),
  createdAt: z.number(),
  registeredCount: z.number(),
  remainingCapacity: z.number(),
});

const AdminSeminarsResponseSchema = z.object({
  items: z.array(SeminarRowSchema).optional(),
  continueCursor: z.string().nullable().optional(),
  isDone: z.boolean().optional(),
  error: z.string().optional(),
  details: z.unknown().optional(),
});

const CreateSeminarResponseSchema = z.object({
  item: z
    .object({
      id: z.string(),
      slug: z.string(),
      title: z.string(),
      status: z.string(),
    })
    .optional(),
  error: z.string().optional(),
});

type SeminarRow = z.infer<typeof SeminarRowSchema>;

export default function SeminarsAdminClient(): ReactElement {
  const [items, setItems] = useState<SeminarRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [continueCursor, setContinueCursor] = useState<string | null>(null);
  const [isDone, setIsDone] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadPage = useCallback(
    async (cursor: string | null, append: boolean): Promise<void> => {
      const params = new URLSearchParams();
      if (cursor) params.set("cursor", cursor);
      const res = await fetch(
        `/api/admin/seminars${params.toString() ? `?${params.toString()}` : ""}`,
        { cache: "no-store" }
      );
      const raw: unknown = await res.json().catch(() => ({}));
      const parsed = AdminSeminarsResponseSchema.safeParse(raw);
      const data = parsed.success ? parsed.data : {};
      if (!res.ok) throw new Error(data.error || "Failed to load seminars");
      if (!parsed.success) throw new Error("Invalid seminars response");
      const nextItems = parsed.data.items ?? [];
      setItems((previous) => (append ? [...previous, ...nextItems] : nextItems));
      setContinueCursor(parsed.data.continueCursor ?? null);
      setIsDone(parsed.data.isDone ?? true);
    },
    []
  );

  useEffect(() => {
    let active = true;
    void loadPage(null, false)
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : "Failed to load seminars");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadPage]);

  async function handleCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    const formEl = event.currentTarget;
    const form = new FormData(formEl);
    const startRaw = String(form.get("startAt") ?? "");
    if (!startRaw) {
      setError("Start time is required");
      return;
    }
    const startDate = new Date(startRaw);
    if (Number.isNaN(startDate.getTime())) {
      setError("Start time is invalid");
      return;
    }
    const capacityRaw = Number(form.get("capacity") ?? 100);
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        title: String(form.get("title") ?? ""),
        slug: String(form.get("slug") ?? "").trim() || undefined,
        description: String(form.get("description") ?? "").trim() || undefined,
        hostName: String(form.get("hostName") ?? "").trim() || undefined,
        startAt: startDate.toISOString(),
        timezone: String(form.get("timezone") ?? "").trim() || undefined,
        capacity: capacityRaw,
        status: String(form.get("status") ?? "draft"),
      };
      const endRaw = String(form.get("endAt") ?? "");
      if (endRaw) {
        const endDate = new Date(endRaw);
        if (Number.isNaN(endDate.getTime())) {
          setError("End time is invalid");
          return;
        }
        payload.endAt = endDate.toISOString();
      }
      const res = await fetch("/api/admin/seminars", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const raw: unknown = await res.json().catch(() => ({}));
      const parsed = CreateSeminarResponseSchema.safeParse(raw);
      const data = parsed.success ? parsed.data : {};
      if (!res.ok) throw new Error(data.error || "Failed to create seminar");
      if (!parsed.success || !parsed.data.item) {
        throw new Error("Invalid create seminar response");
      }
      formEl.reset();
      await loadPage(null, false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to create seminar");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLoadMore(): Promise<void> {
    if (!continueCursor || isDone) return;
    setLoadingMore(true);
    setError(null);
    try {
      await loadPage(continueCursor, true);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load more seminars");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="container mx-auto py-8">
      <div className="mb-6">
        <h1 className="text-3xl font-bold">Seminars</h1>
        <p className="text-muted-foreground">
          Create and list Seminar MVP events (staging-only feature flag).
        </p>
      </div>
      {error ? (
        <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </div>
      ) : null}
      <form onSubmit={handleCreate} className="mb-8 grid gap-3 rounded-lg border p-4 md:grid-cols-2">
        <label className="flex flex-col gap-1 text-sm">
          <span>Title</span>
          <input name="title" required maxLength={160} className="rounded border px-2 py-1" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>Slug (optional)</span>
          <input name="slug" maxLength={120} placeholder="neil-gray-jan-seminar" className="rounded border px-2 py-1" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>Host name</span>
          <input name="hostName" maxLength={120} className="rounded border px-2 py-1" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>Capacity (1–300)</span>
          <input name="capacity" type="number" min={1} max={300} defaultValue={100} required className="rounded border px-2 py-1" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>Start time</span>
          <input name="startAt" type="datetime-local" required className="rounded border px-2 py-1" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>End time (optional)</span>
          <input name="endAt" type="datetime-local" className="rounded border px-2 py-1" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>Timezone label (optional)</span>
          <input name="timezone" maxLength={80} placeholder="America/Chicago" className="rounded border px-2 py-1" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>Status</span>
          <select name="status" defaultValue="draft" className="rounded border px-2 py-1">
            <option value="draft">Draft</option>
            <option value="published">Published</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm md:col-span-2">
          <span>Description</span>
          <textarea name="description" rows={3} maxLength={5000} className="rounded border px-2 py-1" />
        </label>
        <div className="md:col-span-2">
          <button type="submit" disabled={submitting} className="rounded bg-black px-4 py-2 text-sm text-white disabled:opacity-50">
            {submitting ? "Creating..." : "Create seminar"}
          </button>
        </div>
      </form>
      <div className="rounded-lg border">
        {loading ? (
          <p className="p-4 text-sm">Loading seminars...</p>
        ) : items.length === 0 ? (
          <p className="p-4 text-sm">No seminars yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left">
                  <th className="p-3">Title</th>
                  <th className="p-3">Slug</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Start</th>
                  <th className="p-3">Capacity</th>
                  <th className="p-3">Registered</th>
                </tr>
              </thead>
              <tbody>
                {items.map((seminar) => (
                  <tr key={seminar.id} className="border-b">
                    <td className="p-3">{seminar.title}</td>
                    <td className="p-3 font-mono">{seminar.slug}</td>
                    <td className="p-3">{seminar.status}</td>
                    <td className="p-3">{new Date(seminar.startAt).toLocaleString()}</td>
                    <td className="p-3">{seminar.capacity}</td>
                    <td className="p-3">
                      {seminar.registeredCount} / {seminar.capacity} ({seminar.remainingCapacity} left)
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {continueCursor && !isDone ? (
              <div className="p-4">
                <button
                  type="button"
                  onClick={() => void handleLoadMore()}
                  disabled={loadingMore}
                  className="rounded border px-4 py-2 text-sm disabled:opacity-50"
                >
                  {loadingMore ? "Loading..." : "Load more"}
                </button>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
