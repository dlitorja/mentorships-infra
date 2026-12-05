/**
 * Claim email for an unlinked buyer (W5b).
 *
 * Two shapes, same copy:
 * - the address already has a Clerk account → a 30-day sign-in link;
 * - it does not → a link to sign up **with this address**, so the existing
 *   `clerk/user.created` linker can move the packs when the account is made.
 *
 * The email never claims a pack has been moved, and never asks the buyer to
 * use a different address: that is the identity decision the Admin surface
 * deliberately leaves to a human.
 */
export function buildClaimAccountEmail(args: {
  baseUrl: string;
  email: string;
  signInUrl?: string;
  signUpUrl?: string;
}): { subject: string; html: string; text: string } {
  const isSignIn = Boolean(args.signInUrl);
  const subject = isSignIn
    ? "Your mentorship sessions are ready"
    : "You have mentorship sessions waiting";
  const heading = isSignIn
    ? "Open your mentorship dashboard"
    : "Create your account to open your sessions";
  const body = isSignIn
    ? "Use the button below to sign in. No password is needed."
    : `You bought mentorship sessions with this address (${args.email}). Create your account with the same address and your sessions will be waiting.`;
  const actionUrl = args.signInUrl ?? args.signUpUrl ?? `${args.baseUrl}/sign-up`;
  const actionLabel = isSignIn ? "Open my dashboard" : "Create my account";
  const footnote = isSignIn
    ? "This link is valid for 30 days. If it expires, request a new one at the sign-in page using this address."
    : `Sign up with ${args.email} so the sessions attach to your account. Using a different address would need a human to move them.`;

  const html = `<div style="font-family:Arial,sans-serif;color:#111">
  <h2 style="margin:0 0 12px">${heading}</h2>
  <p style="margin:0 0 16px">${body}</p>
  <p style="margin:0 0 16px"><a href="${actionUrl}" style="background:#111;color:#fff;padding:10px 14px;border-radius:6px;text-decoration:none">${actionLabel}</a></p>
  <p style="margin:8px 0 0;font-size:14px">${footnote}</p>
  <p style="margin:16px 0 0;font-size:12px;color:#6b7280">Questions? Reply to this email.</p>
</div>`;

  const text = `${heading}\n\n${body}\n\n${actionLabel}: ${actionUrl}\n\n${footnote}`;

  return { subject, html, text };
}
