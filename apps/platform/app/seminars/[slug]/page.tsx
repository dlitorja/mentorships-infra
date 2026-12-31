import type { ReactElement } from "react";
import { notFound } from "next/navigation";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/convex";
import { isSeminarMvpEnabled } from "@/lib/seminar-feature";
import { normalizeSeminarSlug } from "../../../../../convex/lib/seminarPolicy";
import { SeminarSignupForm } from "./signup-form";

export const dynamic = "force-dynamic";

export default async function SeminarPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<ReactElement> {
  if (!isSeminarMvpEnabled()) notFound();
  const { slug: rawSlug } = await params;
  const slug = normalizeSeminarSlug(rawSlug);
  if (!slug) notFound();
  let seminar;
  try {
    seminar = await getConvexClient().query(api.seminars.getPublicSeminarBySlug, {
      slug,
    });
  } catch {
    notFound();
  }
  if (!seminar) notFound();

  return (
    <main className="container mx-auto max-w-2xl py-10">
      <h1 className="mb-2 text-3xl font-bold">{seminar.title}</h1>
      {seminar.hostName ? (
        <p className="mb-2 text-sm text-muted-foreground">Hosted by {seminar.hostName}</p>
      ) : null}
      <p className="mb-4 text-sm">
        {new Date(seminar.startAt).toLocaleString("en-US", {
          dateStyle: "full",
          timeStyle: "short",
          timeZone: "UTC",
        })}{" "}
        UTC{seminar.timezone ? ` (${seminar.timezone})` : ""}
      </p>
      {seminar.description ? (
        <p className="mb-6 whitespace-pre-wrap">{seminar.description}</p>
      ) : null}
      <p className="mb-4 text-sm">
        {seminar.remainingCapacity > 0
          ? `${seminar.remainingCapacity} of ${seminar.capacity} seats available`
          : "This seminar is full."}
      </p>
      <SeminarSignupForm
        slug={seminar.slug}
        remainingCapacity={seminar.remainingCapacity}
      />
    </main>
  );
}
