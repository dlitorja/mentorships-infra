"use client";

import React from "react";
import { useClerk } from "@clerk/nextjs";

interface NoAccessProps {
  email?: string | null;
  clerkUserId?: string | null;
}

/**
 * Terminal state for a signed-in Clerk user who has no Huckleberry Drive
 * `users` row (or an unsupported role).
 *
 * This must NOT redirect to `/sign-in`: Clerk's `<SignIn />` sends an
 * already-signed-in user straight back to the app, so redirecting here
 * produces a `/dashboard` ⇄ `/sign-in` loop with no way out. Render an
 * explanation and a sign-out instead.
 */
export function NoAccess({ email, clerkUserId }: NoAccessProps): React.ReactElement {
  const { signOut } = useClerk();

  return (
    <div className="mx-auto max-w-xl space-y-4 rounded-xl border border-slate-700 bg-slate-800/30 p-8">
      <h1 className="text-2xl font-bold text-slate-100">No Huckleberry Drive access</h1>
      <p className="text-slate-300">
        {email ? (
          <>
            You are signed in as <span className="font-medium text-slate-100">{email}</span>, but
            this account is not provisioned for Huckleberry Drive.
          </>
        ) : (
          <>You are signed in, but this account is not provisioned for Huckleberry Drive.</>
        )}
      </p>
      <p className="text-sm text-slate-400">
        Your Clerk account exists, but it is not linked to a Huckleberry Drive
        user record{email ? ` for ${email}` : ""}. Ask a Huckleberry Drive admin
        (or support) to link this account, or to correct its role if it already
        has one, then reload this page.
      </p>
      <p className="text-sm text-slate-400">
        Signing out and back in will not fix this on its own — the account has
        to be linked on the Drive side first.
      </p>
      <button
        type="button"
        onClick={() => {
          void signOut({ redirectUrl: "/sign-in" });
        }}
        className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-500"
      >
        Sign out
      </button>
      {clerkUserId && (
        <p className="font-mono text-xs text-slate-500">
          Account ID (for support requests): {clerkUserId}
        </p>
      )}
    </div>
  );
}
