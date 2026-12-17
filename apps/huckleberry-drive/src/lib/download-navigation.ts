/**
 * Navigate the current window to a signed download URL. The URL responds with
 * a Content-Disposition attachment, so the browser downloads the file without
 * leaving the share page.
 */
export function navigateToDownload(url: string): void {
  window.location.href = url;
}
