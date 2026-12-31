"use client";

import { useState, type FormEvent } from "react";

export function SeminarSignupForm({
  slug,
  remainingCapacity,
}: {
  slug: string;
  remainingCapacity: number;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [remaining, setRemaining] = useState(remainingCapacity);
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
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        capacityRemaining?: number;
      };
      if (!res.ok) {
        setError(data.error || "Registration failed");
        return;
      }
      if (typeof data.capacityRemaining === "number") {
        setRemaining(data.capacityRemaining);
      } else {
        setRemaining((current) => Math.max(0, current - 1));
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

  if (remaining <= 0) {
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
      {message ? <p className="text-sm text-green-700">{message}</p> : null}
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
