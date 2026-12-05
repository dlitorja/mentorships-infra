/**
 * A focused "here is a fresh sign-in link" email for the checkout resend path.
 * The purchase confirmation carries the receipt; this one only exists because
 * the original link was missing or expired, so it stays short.
 */
export function buildSignInLinkEmail(args: {
  baseUrl: string;
  orderId: string;
  signInUrl: string;
}): { subject: string; html: string; text: string } {
  const subject = "Your sign-in link";
  const html = `<div style="font-family:Arial,sans-serif;color:#111">
  <h2 style="margin:0 0 12px">Open your mentorship dashboard</h2>
  <p style="margin:0 0 16px">Use the button below to sign in. No password is needed.</p>
  <p style="margin:0 0 16px"><a href="${args.signInUrl}" style="background:#111;color:#fff;padding:10px 14px;border-radius:6px;text-decoration:none">Open my dashboard</a></p>
  <p style="margin:8px 0 0;font-size:14px">This link is valid for 30 days. If it expires, request a new one at <a href="${args.baseUrl}/sign-in">${args.baseUrl}/sign-in</a> using this email address.</p>
  <p style="margin:16px 0 0;font-size:12px;color:#6b7280">Order ${args.orderId}</p>
</div>`;
  const text = `Open your mentorship dashboard: ${args.signInUrl}\n\nThis link is valid for 30 days. If it expires, request a new one at ${args.baseUrl}/sign-in using this email address.\n\nOrder ${args.orderId}`;
  return { subject, html, text };
}
