import type { MetadataRoute } from "next";

import { fetchPublicInstructors } from "@/lib/instructors-public";

// The roster lives in Convex; regenerate the sitemap from the live list.
export const dynamic = "force-dynamic";

function getBaseUrl(): string {
  return process.env.NEXT_PUBLIC_URL ?? "https://mentorships.huckleberry.art";
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = getBaseUrl();

  let instructorPaths: MetadataRoute.Sitemap = [];
  try {
    const instructors = await fetchPublicInstructors();
    instructorPaths = instructors
      .filter((instructor) => typeof instructor.slug === "string")
      .map((instructor) => ({
        url: `${baseUrl}/instructors/${instructor.slug}`,
        changeFrequency: "monthly" as const,
        priority: 0.7,
      }));
  } catch (error) {
    console.error("Failed to build instructor sitemap entries:", error);
  }

  return [
    {
      url: `${baseUrl}/`,
      changeFrequency: "weekly",
      priority: 1,
    },
    {
      url: `${baseUrl}/instructors`,
      changeFrequency: "weekly",
      priority: 0.9,
    },
    ...instructorPaths,
  ];
}
