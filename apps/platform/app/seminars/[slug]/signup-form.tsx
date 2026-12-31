"use client";

import type { FormEvent, ReactElement } from "react";
import { useState } from "react";
import { z } from "zod";

const SignupResponseSchema = z.object({
  ok: z.boolean().optional(),
  status: z.string().optional(),
  error: z.string().optional(),
});

export function SeminarSignupForm({
  slug,
  remainingCapacity,
}: {
  slug: string;
  remainingCapacity: number;
}): ReactElement {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch(`/api/seminars/${encodeURIComponent(slug)}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email }),
      });
      const raw: unknown = await res.json().catch(() => ({}));
      const parsed = SignupResponseSchema.safeParse(raw);
      const data = parsed.success ? parsed.data : {};
      if (!res.ok) {
        setError(data.error || "Registration failed");
        return;
      }
      if (!parsed.success || !parsed.data.ok) {
        setError("Registration failed");
        return;
      }
      setMessage("You're registered. We'll follow up with seminar details.");
      setName("");
      setEmail("");
    } catch {
      setError("Registration failed. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  if (message) {
    return <p className="rounded border p-4 text-sm text-green-700">{message}</p>;
  }
  if (remainingCapacity <= 0) {
    return <p className="rounded border p-4 text-sm">This seminar is full.</p>;
  }

  return (
    <form onSubmit={handleSubmit} className="grid gap-3 rounded-lg border p-4">
      <label className="flex flex-col gap-1 text-sm">
        <span>Name</span>
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
          maxLength={120}
          className="rounded border px-2 py-1"
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span>Email</span>
        <input
          type="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
          maxLength={254}
          className="rounded border px-2 py-1"
        />
      </label>
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      <button
        type="submit"
        disabled={submitting}
        className="rounded bg-black px-4 py-2 text-sm text-white disabled:opacity-50"
      >
        {submitting ? "Registering..." : "Register"}
      </button>
    </form>
  );
}
