/**
 * API client utilities for TanStack Query
 * 
 * Provides type-safe fetch wrappers with error handling.
 * Use these functions as queryFn in useQuery/useMutation.
 */

import { z } from "zod";
import { normalizeBaseUrl } from "@mentorships/emails/base-url";
import { ApiRoutes } from "../routes";

/**
 * Error thrown by apiFetch for non-OK responses. Includes the HTTP status
 * and parsed response body so callers can handle specific status codes.
 */
export class ApiFetchError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly data: unknown
  ) {
    super(message);
    this.name = "ApiFetchError";
  }
}

async function parseJsonErrorBody(
  response: Response
): Promise<{ error: string; [key: string]: unknown }> {
  const body = await response.json().catch(() => null);
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const message =
      typeof body.error === "string"
        ? body.error
        : typeof body.message === "string"
          ? body.message
          : `HTTP ${response.status}: ${response.statusText}`;
    return { ...(body as Record<string, unknown>), error: message };
  }
  return { error: `HTTP ${response.status}: ${response.statusText}` };
}

function throwApiFetchError(response: Response, data: unknown): never {
  const body =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  const message =
    typeof body.error === "string"
      ? body.error
      : typeof body.message === "string"
        ? body.message
        : `Request failed: ${response.statusText}`;
  throw new ApiFetchError(message, response.status, data);
}

/**
 * Absolute base for API calls that run outside the browser.
 *
 * Relative URLs only resolve in a document context, so a server-side call such
 * as `fetch("/api/admin/stats")` throws `TypeError: Failed to parse URL`. That
 * happened on every `/admin` render while the dashboard sections used
 * `useSuspenseQuery` (which fetches during render, including on the server).
 * Those components now use `useQuery`; this guard keeps any future server-side
 * call honest instead of failing with an unhelpful parser error.
 *
 * `normalizeBaseUrl` rejects the redacted placeholders this repo's `.env.local`
 * template uses, so a poisoned value falls through to the next candidate.
 */
function getServerApiBaseUrl(): string | null {
  return (
    normalizeBaseUrl(process.env.NEXT_PUBLIC_APP_URL) ??
    normalizeBaseUrl(process.env.NEXT_PUBLIC_URL) ??
    normalizeBaseUrl(process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null)
  );
}

/**
 * Resolve a request URL: unchanged in the browser (relative paths are correct
 * there) and for absolute URLs anywhere; absolute in any other runtime.
 */
export function resolveApiRequestUrl(url: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (typeof window !== "undefined") return url;

  const base = getServerApiBaseUrl();
  if (!base) {
    throw new Error(
      `apiFetch("${url}") ran outside the browser but no absolute base URL is ` +
        `configured. Set NEXT_PUBLIC_APP_URL to an http(s) origin (VERCEL_URL is ` +
        `used automatically on Vercel deployments).`,
    );
  }
  return `${base}${url.startsWith("/") ? "" : "/"}${url}`;
}

/**
 * Type-safe fetch wrapper that handles errors and JSON parsing.
 *
 * Does not set Content-Type for FormData bodies so multipart uploads work.
 */
export async function apiFetch<T>(
  url: string,
  options?: RequestInit
): Promise<T> {
  const isFormData =
    typeof FormData !== "undefined" && options?.body instanceof FormData;
  const response = await fetch(resolveApiRequestUrl(url), {
    ...options,
    headers: {
      ...(isFormData ? {} : { "Content-Type": "application/json" }),
      ...options?.headers,
    },
  });

  if (!response.ok) {
    const error = await parseJsonErrorBody(response);
    throwApiFetchError(response, error);
  }

  return response.json() as Promise<T>;
}

/**
 * Fetch a product by ID
 */
export async function fetchProduct(id: string) {
  return apiFetch<{
    id: string;
    title: string;
    price: string;
    sessionsPerPack: number;
    validityDays: number;
    instructor: {
      id: string;
      userId: string;
    };
  }>(ApiRoutes.product(id));
}

/**
 * Fetch all active products for checkout
 */
export async function fetchProducts() {
  return apiFetch<{
    items: Array<{
      id: string;
      title: string;
      price: string;
      sessionsPerPack: number;
      validityDays: number;
      instructorId: string;
    }>;
  }>(ApiRoutes.products);
}

/**
 * Fetch user's session packs
 */
export async function fetchMySessionPacks() {
  return apiFetch<{
    items: Array<{
      id: string;
      remainingSessions: number;
      expiresAt: Date;
      instructor: {
        id: string;
        userId: string;
      };
    }>;
  }>(ApiRoutes.sessionPacksMe);
}

/**
 * Get waitlist status for current user
 */
export async function fetchWaitlistStatus(instructorSlug?: string) {
  const params = instructorSlug
    ? `?instructorSlug=${encodeURIComponent(instructorSlug)}`
    : "";
  return apiFetch<{
    onWaitlist: boolean;
    entries: Array<{
      id: string;
      instructorSlug: string;
      type: string;
      createdAt: string;
    }>;
  }>(`${ApiRoutes.waitlist}${params}`);
}

/**
 * Join waitlist
 */
export async function joinWaitlist(data: {
  email: string;
  instructorSlug?: string;
  type?: string;
}) {
  return apiFetch<{ success: boolean; message?: string }>(ApiRoutes.waitlist, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Create Stripe checkout session
 */
export async function createCheckoutSession(
  data:
    | { packId: string; email?: string; fullName?: string; promotionCode?: string }
    | { productId: string; email?: string; fullName?: string; promotionCode?: string }
) {
  return apiFetch<{ url: string; orderId?: string; checkoutUrl?: string }>(ApiRoutes.checkoutStripe, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Create PayPal checkout session
 *
 * Supports both { packId } and { productId } shapes for compatibility with the route.
 * Optionally includes guest fields (email, fullName) when the viewer is not signed in.
 */
export async function createPayPalCheckoutSession(
  data:
    | { packId: string; email?: string; fullName?: string }
    | { productId: string; email?: string; fullName?: string }
) {
  return apiFetch<{ orderId: string; url: string }>(ApiRoutes.checkoutPayPal, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Verify checkout session
 */
export async function verifyCheckoutSession(sessionId: string) {
  return apiFetch<{ verified: boolean }>(
    `${ApiRoutes.checkoutVerify}?session_id=${encodeURIComponent(sessionId)}`
  );
}

export type CheckoutStatus = {
  orderStatus: "pending" | "paid" | "refunded" | "failed" | "canceled";
  provider: "stripe" | "paypal";
  totalAmount: string;
  currency: string;
  paymentStatus: "pending" | "completed" | "refunded" | "failed" | null;
  packStatus: "active" | "depleted" | "expired" | "refunded" | null;
  remainingSessions: number | null;
  totalSessions: number | null;
  seatStatus: "active" | "grace" | "released" | null;
  hasWorkspace: boolean;
  /** Set when fulfilment or capture recorded a failure; cleared on complete. */
  failureCode?: string | null;
  failureMessage?: string | null;
  failureDebugId?: string | null;
  /** PayPal order the recorded failure belongs to, when known. */
  failureProviderOrderId?: string | null;
  /** Whether the confirmation carried a working sign-in link. */
  signInLinkStatus?: "sent" | "failed" | "skipped" | null;
  signInLinkSentAt?: number | null;
  onboardingId: string | null;
};

/**
 * Read the fulfilment state for a checkout order.
 *
 * The success page polls this instead of treating the provider redirect as
 * proof of purchase: fulfilment runs asynchronously in Inngest and can trail
 * the redirect by a couple of seconds.
 */
export async function getCheckoutStatus(orderId: string): Promise<CheckoutStatus> {
  return apiFetch<CheckoutStatus>(
    `${ApiRoutes.checkoutStatus}?order_id=${encodeURIComponent(orderId)}`
  );
}

/**
 * Get instructor availability
 */
export async function fetchInstructorAvailability(
  instructorId: string,
  start: string,
  end: string,
  slotMinutes: number = 60
) {
  try {
    const data = await apiFetch<{
      availableSlots?: string[];
      truncated?: boolean;
    }>(
      `${ApiRoutes.instructorAvailability(instructorId)}?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&slotMinutes=${slotMinutes}`
    );
    return {
      availableSlots: data.availableSlots ?? [],
      truncated: data.truncated ?? false,
    };
  } catch (error) {
    if (
      error instanceof ApiFetchError &&
      typeof error.data === "object" &&
      error.data !== null
    ) {
      const code = (error.data as Record<string, unknown>).code;
      if (typeof code === "string") {
        const errorWithCode = new Error(error.message);
        (errorWithCode as Error & { code?: string }).code = code;
        throw errorWithCode;
      }
    }
    throw error;
  }
}

/**
 * Fetch a preview of available time slots for an instructor
 */
export async function fetchInstructorAvailabilityPreview(
  instructorId: string,
  slots: number = 3,
  days: number = 14,
  options?: { studentTimeZone?: string | null }
): Promise<{
  connected: boolean;
  instructorTimeZone?: string | null;
  studentTimeZone?: string | null;
  slots: string[];
  message?: string;
}> {
  const query = new URLSearchParams();
  query.set("slots", String(slots));
  query.set("days", String(days));
  if (options?.studentTimeZone) {
    query.set("studentTimeZone", options.studentTimeZone);
  }
  return apiFetch<{
    connected: boolean;
    instructorTimeZone?: string | null;
    studentTimeZone?: string | null;
    slots: string[];
    message?: string;
  }>(
    `${ApiRoutes.instructorAvailabilityPreview(instructorId)}?${query.toString()}`
  );
}

/**
 * Book a session
 */
export async function bookSession(data: { sessionPackId: string; scheduledAt: string }) {
  return apiFetch<{ success: boolean; sessionId?: string }>(ApiRoutes.sessions, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Create a booking from a selected calendar slot
 */
export async function createBooking(data: {
  instructorId: string;
  start: string;
  end: string;
  timezone: string;
  studentName: string;
  suppressNotifications?: boolean;
}) {
  return apiFetch<{ success: boolean; booking?: { _id?: string; id?: string }; error?: string }>(ApiRoutes.bookings, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Create a recurring weekly series of bookings
 */
export async function createBookingSeries(data: {
  instructorId: string;
  start: string;
  timezone: string;
  weeks: number;
  studentName: string;
}) {
  return apiFetch<{ success: boolean; created?: number; skipped?: number; error?: string }>(ApiRoutes.bookingsSeries, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Send a booking notification for a specific booking
 */
export async function notifyBooking(data: { bookingId: string }) {
  return apiFetch<{ success: boolean; error?: string }>(ApiRoutes.bookingsNotify, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Update instructor settings
 */
export async function updateInstructorSettings(data: {
  timeZone?: string | null;
  workingHours?: Record<string, Array<{ start: string; end: string }>>;
  bufferMinutesBetweenSessions?: number | null;
  minBookingLeadMinutes?: number | null;
  maxBookingAdvanceDays?: number | null;
  blockedDateRanges?: Array<{ start: string; end: string; label?: string }> | null;
}) {
  return apiFetch<{ success: boolean }>(ApiRoutes.instructorSettings, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

/**
 * Upload onboarding images
 */
export async function uploadOnboardingImages(formData: FormData) {
  return apiFetch<{
    success: true;
    submissionId: string;
    images: Array<{ path: string; storageId: string; mimeType: string; sizeBytes: number }>;
  }>(ApiRoutes.onboardingUploads, {
    method: "POST",
    body: formData,
  });
}

/**
 * Submit onboarding
 */
export async function submitOnboarding(data: {
  submissionId: string;
  sessionPackId: string;
  goals: string;
  imageObjects: Array<{ path: string; storageId: string; mimeType: string; sizeBytes: number }>;
}) {
  return apiFetch<{ success: boolean }>(ApiRoutes.onboardingSubmit, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Submit contact form
 */
export async function submitContact(data: { email: string; artGoals: string }) {
  return apiFetch<{ success: boolean }>(ApiRoutes.contacts, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Create product from Stripe
 */
export async function createProductFromStripe(data: {
  productId?: string;
  priceId?: string;
  instructorId?: string;
}) {
  return apiFetch<{
    success: boolean;
    message: string;
    product?: {
      id: string;
      title: string;
      price: string;
      stripePriceId: string;
    };
  }>(ApiRoutes.productsCreateFromStripe, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export type MentorshipType = "one-on-one" | "group";

/**
 * Create a new product with full fields
 */
export async function createProduct(data: {
  instructorId: string;
  title: string;
  description?: string;
  imageUrl?: string;
  price: string;
  currency?: string;
  sessionsPerPack: number;
  validityDays: number;
  mentorshipType: MentorshipType;
  enableStripe: boolean;
  enablePayPal: boolean;
  active?: boolean;
}) {
  return apiFetch<{
    success: boolean;
    message: string;
    product: {
      id: string;
      title: string;
      price: string;
      currency: string;
      sessionsPerPack: number;
      validityDays: number;
      mentorshipType: string;
      stripe: {
        productId: string;
        productLink: string;
        priceId: string;
        priceLink: string;
      } | null;
      paypal: {
        productId: string;
        productLink: string;
      } | null;
    };
  }>(ApiRoutes.adminProducts, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Update an existing product
 */
export async function updateProduct(
  id: string,
  data: {
    instructorId?: string;
    title: string;
    description?: string;
    imageUrl?: string;
    price: string;
    currency?: string;
    sessionsPerPack: number;
    validityDays: number;
    mentorshipType?: "one-on-one" | "group";
    enableStripe: boolean;
    enablePayPal: boolean;
    /** Product visibility; omit to keep the provider-derived behaviour. */
    active?: boolean;
    deactivateOldPrice?: boolean;
  }
) {
  const response = await apiFetch<unknown>(ApiRoutes.adminProduct(id), {
    method: "PUT",
    body: JSON.stringify(data),
  });
  return UpdateProductResponseSchema.parse(response);
}

const UpdateProductResponseSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  product: z.object({
    id: z.string(),
    instructorId: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    imageUrl: z.string().nullable(),
    price: z.string(),
    currency: z.string(),
    sessionsPerPack: z.number(),
    validityDays: z.number(),
    mentorshipType: z.string(),
    stripePriceId: z.string().nullable(),
    stripeProductId: z.string().nullable(),
    paypalProductId: z.string().nullable(),
    active: z.boolean(),
  }),
  changes: z
    .object({
      priceChanged: z.boolean(),
      newStripePriceId: z.string().nullable(),
      oldStripePriceId: z.string().nullable(),
    })
    .optional(),
});

/**
 * Get current user settings
 */
export async function getUserSettings() {
  return apiFetch<{
    userId: string;
    email: string;
    timeZone: string | null;
    discordConnected: boolean;
  }>(ApiRoutes.userSettings);
}

/**
 * Update user timezone
 */
export async function updateUserTimeZoneSetting(timeZone: string) {
  return apiFetch<{ success: boolean; timeZone: string }>(ApiRoutes.userSettings, {
    method: "PATCH",
    body: JSON.stringify({ timeZone }),
  });
}

export type InstructorProfileSocials = Record<string, string | undefined> | null;

/**
 * Update the authenticated instructor's profile.
 * Returns the raw response shape so callers can handle validationErrors.
 */
export async function updateInstructorProfile(data: {
  name: string;
  tagline: string | null;
  bio: string | null;
  specialties: string[];
  background: string[];
  profileImageUrl: string | null;
  profileImageUploadPath: string | null;
  portfolioImages: string[];
  socials: InstructorProfileSocials;
}) {
  try {
    const responseData = await apiFetch<{
      success?: boolean;
      error?: string;
      validationErrors?: string[];
    }>(ApiRoutes.instructorProfile, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
    return { ok: true as const, status: 200, data: responseData };
  } catch (error) {
    if (error instanceof ApiFetchError) {
      return {
        ok: false as const,
        status: error.status,
        data: error.data as { success?: boolean; error?: string; validationErrors?: string[] },
      };
    }
    throw error;
  }
}

/**
 * Create a testimonial for the current instructor
 */
export async function createTestimonial(data: { name: string; text: string }) {
  return apiFetch<{ success: boolean; message?: string; testimonial?: { id: string; name: string; text: string; createdAt: string } }>(ApiRoutes.instructorTestimonials, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Delete a testimonial for the current instructor
 */
export async function deleteTestimonial(id: string) {
  return apiFetch<{ success: boolean; message?: string }>(ApiRoutes.instructorTestimonial(id), {
    method: "DELETE",
  });
}

/**
 * Create a student result for the current instructor
 */
export async function createStudentResult(data: {
  imageUrl: string;
  imageUploadPath?: string;
  studentName?: string;
}) {
  return apiFetch<{ success: boolean; message?: string; studentResult?: { id: string; imageUrl: string | null; imageUploadPath: string | null; studentName: string | null; createdAt: string } }>(ApiRoutes.instructorStudentResults, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Delete a student result for the current instructor
 */
export async function deleteStudentResult(id: string) {
  return apiFetch<{ success: boolean; message?: string }>(ApiRoutes.instructorStudentResult(id), {
    method: "DELETE",
  });
}

/**
 * Google Calendar
 */

export type Calendar = {
  id: string;
  summary: string;
  accessRole: string;
  primary: boolean;
};

export type CalendarsResponse = {
  connected: boolean;
  calendars: Calendar[];
  selected: {
    eventCalendarId: string;
    availabilityCalendarIds: string[];
  };
};

/**
 * List Google calendars for the current instructor
 */
export async function getGoogleCalendars() {
  try {
    return await apiFetch<CalendarsResponse>(ApiRoutes.googleCalendars);
  } catch (error) {
    if (error instanceof ApiFetchError && error.status === 409) {
      const body =
        typeof error.data === "object" && error.data !== null
          ? (error.data as Record<string, unknown>)
          : null;
      const message = body && typeof body.error === "string" ? body.error : "Google Calendar not connected";
      throw new Error(message);
    }
    throw error;
  }
}

/**
 * Save Google Calendar selection
 */
export async function saveGoogleCalendarSelection(data: {
  eventCalendarId: string;
  availabilityCalendarIds: string[];
}) {
  return apiFetch<{ success: boolean }>(ApiRoutes.googleCalendarsSelect, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Disconnect Google Calendar
 */
export async function disconnectGoogleCalendar() {
  return apiFetch<{ success: boolean }>(ApiRoutes.googleAuthDisconnect, {
    method: "POST",
  });
}

/**
 * Session actions
 */

/**
 * Reschedule a session
 */
export async function rescheduleSession(sessionId: string, newScheduledAt: number) {
  return apiFetch<{ success: boolean }>(ApiRoutes.sessionReschedule(sessionId), {
    method: "POST",
    body: JSON.stringify({ newScheduledAt }),
  });
}

/**
 * Cancel a session
 */
export async function cancelSession(sessionId: string, reason?: string) {
  return apiFetch<{ success: boolean }>(ApiRoutes.sessionCancel(sessionId), {
    method: "POST",
    body: JSON.stringify({ reason: reason || undefined }),
  });
}

/**
 * Update session notes
 */
export async function updateSessionNotes(sessionId: string, notes: string) {
  return apiFetch<{ success: boolean }>(ApiRoutes.sessionNotes(sessionId), {
    method: "PATCH",
    body: JSON.stringify({ notes: notes.trim() }),
  });
}

/**
 * Session packs
 */

export type SessionPackUpdateResponse = {
  success: boolean;
  sessionPack: {
    id: string;
    totalSessions: number;
    remainingSessions: number;
    status: string;
  };
};

export type SessionPackUpdateAction =
  | { action: "increment"; amount?: number }
  | { action: "decrement"; amount?: number }
  | { action: "set"; amount: number }
  | {
      action: "setBoth";
      totalSessions: number;
      remainingSessions: number;
      expectedTotalSessions: number;
      expectedRemainingSessions: number;
    }
  | {
      action: "restore";
      totalSessions: number;
      remainingSessions: number;
      expectedTotalSessions: number;
      expectedRemainingSessions: number;
    };

/**
 * Update a session pack's counts.
 * Returns the raw response so callers can handle the 409 conflict response.
 */
export async function updateSessionPack(
  sessionPackId: string,
  action: SessionPackUpdateAction
) {
  try {
    const json = await apiFetch<Partial<SessionPackUpdateResponse> & { error?: string }>(
      ApiRoutes.instructorSessionPack(sessionPackId),
      {
        method: "PATCH",
        body: JSON.stringify(action),
      }
    );
    return { ok: true as const, status: 200, json };
  } catch (error) {
    if (error instanceof ApiFetchError) {
      return {
        ok: false as const,
        status: error.status,
        json: error.data as Partial<SessionPackUpdateResponse> & { error?: string },
      };
    }
    return { ok: false as const, status: 500, json: { error: "Unexpected error" } };
  }
}

/**
 * Get a session pack by ID
 */
export async function getSessionPack(id: string) {
  return apiFetch<{
    success: boolean;
    sessionPack: {
      id: string;
      userId: string;
      instructorId: string;
      productId: string;
      totalSessions: number;
      remainingSessions: number;
      status: string;
      purchasedAt: number;
      expiresAt: number | null;
      studentName?: string;
      studentEmail?: string;
      productTitle?: string;
    };
  }>(ApiRoutes.instructorSessionPack(id));
}

/**
 * Preview the email for a session action
 */
export async function previewSessionEmail(
  sessionId: string,
  body: {
    type: "reschedule" | "cancel";
    newScheduledAt?: number;
    reason?: string;
  },
  signal?: AbortSignal
) {
  return apiFetch<{ preview: { subject: string; html: string } }>(
    ApiRoutes.instructorSessionEmailPreview(sessionId),
    {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    }
  );
}

/**
 * Get details for a student as an instructor
 */
export async function getInstructorStudentDetails(studentId: string) {
  return apiFetch<{
    userId: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    timeZone: string | null;
    sessionPack: {
      id: string;
      totalSessions: number;
      remainingSessions: number;
      expiresAt: number | null;
      status: string;
    } | null;
    sessions: Array<{
      id: string;
      scheduledAt: number;
      completedAt: number | null;
      canceledAt: number | null;
      status: string;
      notes: string | null;
      cancelReason: string | null;
    }>;
  }>(ApiRoutes.instructorStudent(studentId));
}

/**
 * Book a session for a student as an instructor
 */
export async function bookSessionForStudent(
  studentId: string,
  data: {
    scheduledAt: string;
    sessionPackId: string;
    notes?: string;
  }
) {
  return apiFetch<{ success: boolean; sessionId?: string }>(ApiRoutes.instructorStudentSessions(studentId), {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Video
 */

/**
 * Get a Daily meeting token for a room
 */
export async function getVideoToken(roomName: string) {
  return apiFetch<{ token: string }>(ApiRoutes.videoToken(roomName));
}

/**
 * Post recording consent for a session
 */
export async function postVideoConsent(sessionId: string, consent: boolean) {
  return apiFetch<{ recordingConsent: boolean; changed: boolean }>(ApiRoutes.videoConsent(sessionId), {
    method: "POST",
    body: JSON.stringify({ consent }),
  });
}

/**
 * Start an ad-hoc video call
 */
export async function startAdhocCall(data: {
  workspaceId: string;
  recordingConsent: boolean;
}) {
  return apiFetch<{ sessionId: string; roomName: string; roomUrl: string }>(ApiRoutes.videoStartAdhoc, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Start cloud recording on a live call (instructor only).
 *
 * Server-side prerequisites: instructor role, live call, combined
 * recording consent, and the Daily room patched to
 * `enable_recording: "cloud"`. The caller must then invoke Daily's
 * client `startRecording({ type: "cloud" })`.
 */
export async function startVideoRecording(sessionId: string) {
  return apiFetch<{
    roomName: string;
    recordingEnabled: boolean;
    recordingStartedAt: number;
  }>(ApiRoutes.videoRecordingStart(sessionId), { method: "POST" });
}

/**
 * Releases a mid-call recording-start claim when Daily never confirmed
 * the recording (error event or start watchdog timeout). Lets the
 * instructor retry after a transient Daily failure.
 */
export async function releaseVideoRecordingStart(
  sessionId: string,
  startedAt: number
) {
  return apiFetch<{ released: boolean }>(
    ApiRoutes.videoRecordingStartRelease(sessionId),
    {
      method: "POST",
      body: JSON.stringify({ startedAt }),
    }
  );
}

/**
 * Confirms a mid-call recording start after Daily emits
 * `recording-started`. Promotes the pending claim to the permanent
 * one-start marker so reloads cannot start a second recording.
 */
export async function confirmVideoRecordingStart(
  sessionId: string,
  startedAt: number,
  options?: { autoStarted?: boolean }
) {
  const body: { startedAt: number; autoStarted?: boolean } = { startedAt };
  if (options?.autoStarted) {
    body.autoStarted = true;
  }
  return apiFetch<{ confirmed: boolean }>(
    ApiRoutes.videoRecordingStartConfirm(sessionId),
    {
      method: "POST",
      body: JSON.stringify(body),
    }
  );
}

/**
 * Retry recording transfer for a session
 */
export async function retryRecordingTransfer(sessionId: string) {
  return apiFetch<{ success?: boolean }>(ApiRoutes.videoRecordingRetry(sessionId), {
    method: "POST",
    credentials: "include",
  });
}

/**
 * Re-runs only the Daily-side delete for a `ready` recording whose
 * Daily copy still exists (`recordingDailyCleanupStatus === "failed"`).
 */
export async function deleteDailyRecording(sessionId: string) {
  return apiFetch<{ ok?: boolean; attemptNumber?: number; runId?: string }>(
    ApiRoutes.videoRecordingDeleteDaily(sessionId),
    {
      method: "POST",
      credentials: "include",
    }
  );
}

/**
 * Fetch a signed stream URL for a video recording
 */
export async function getVideoRecordingStreamUrl(sessionId: string) {
  return apiFetch<{ url: string; expiresAt: number }>(`${ApiRoutes.videoRecording(sessionId)}?kind=stream`, {
    credentials: "include",
    cache: "no-store",
  });
}

/**
 * Admin instructors
 */

export type AdminInstructorListItem = {
  id?: string;
  instructorId: string;
  userId: string;
  name?: string;
  email: string;
  displayName: string;
  slug?: string;
  specialties?: string[];
  isActive?: boolean;
  isListed?: boolean;
  /** Set for soft-deleted instructors. */
  deletedAt?: number | null;
  oneOnOneInventory: number;
  groupInventory: number;
  maxActiveStudents: number;
  activeStudentCount: number;
  productActiveOneOnOne?: boolean;
  productActiveGroup?: boolean;
  createdAt: string;
};

/**
 * List instructors for admin
 */
export async function getAdminInstructors(params?: {
  pageSize?: number;
  page?: number;
  includeInactive?: boolean;
  connected?: boolean;
  /** active | inactive | deleted | all */
  status?: string;
  search?: string;
}) {
  const searchParams = new URLSearchParams();
  if (params?.pageSize) searchParams.set("pageSize", params.pageSize.toString());
  if (params?.page) searchParams.set("page", params.page.toString());
  if (params?.includeInactive) searchParams.set("includeInactive", "true");
  if (params?.connected) searchParams.set("connected", "true");
  if (params?.status) searchParams.set("status", params.status);
  if (params?.search) searchParams.set("search", params.search);
  const query = searchParams.toString();
  return apiFetch<{
    instructors: AdminInstructorListItem[];
    total?: number;
    page?: number;
    pageSize?: number;
  }>(`${ApiRoutes.adminInstructors}${query ? `?${query}` : ""}`);
}

/**
 * Get a single instructor for admin
 */
export async function getAdminInstructor(id: string) {
  return apiFetch<{
    id: string;
    name: string;
    slug: string;
    email: string | null;
    discordVoiceChannelUrl?: string | null;
    tagline: string | null;
    bio: string | null;
    specialties: string[];
    background: string[];
    profileImageUrl: string | null;
    profileImageUploadPath: string | null;
    portfolioImages: string[];
    socials: Record<string, string> | null;
    isActive: boolean;
    userId: string | null;
    instructorId: string | null;
    oneOnOneInventory: number;
    groupInventory: number;
    maxActiveStudents: number;
    updatedAt: string | null;
    testimonials: Array<{ id: string; name: string; text: string; createdAt: string }>;
    studentResults: Array<{ id: string; imageUrl: string | null; imageUploadPath: string | null; studentName: string | null; createdAt: string }>;
  }>(ApiRoutes.adminInstructor(id));
}

export type UpdateAdminInstructorInput = {
  name?: string;
  slug?: string;
  email?: string | null;
  discordVoiceChannelUrl?: string | null;
  tagline?: string | null;
  bio?: string | null;
  specialties?: string[];
  background?: string[];
  profileImageUrl?: string | null;
  profileImageUploadPath?: string | null;
  portfolioImages?: string[];
  socials?: Record<string, string> | null;
  isActive?: boolean;
  userId?: string | null;
  oneOnOneInventory?: number;
  groupInventory?: number;
  maxActiveStudents?: number;
  instructorId?: string | null;
  useKajabiCheckout?: boolean;
  kajabiCheckoutUrlOneOnOne?: string | null;
  kajabiCheckoutUrlGroup?: string | null;
};

/**
 * Update an instructor as admin
 */
export async function updateAdminInstructor(
  id: string,
  data: UpdateAdminInstructorInput,
  deactivateProducts: boolean = false
) {
  return apiFetch<{
    success: boolean;
    message: string;
    productsDeactivated?: {
      stripeSuccess: string[];
      stripeFailed: { id: string; error: string }[];
    };
    instructor?: {
      id: string;
      name: string;
      slug: string;
      tagline: string | null;
      bio: string | null;
      specialties: string[];
      background: string[];
      profileImageUrl: string | null;
      portfolioImages: string[];
      socials: Record<string, string> | null;
      isActive: boolean;
      userId: string | null;
      instructorId: string | null;
      updatedAt: string;
    };
  }>(ApiRoutes.adminInstructor(id), {
    method: "PUT",
    body: JSON.stringify({ ...data, deactivateProducts }),
  });
}

/**
 * Delete an instructor as admin
 */
export async function deleteAdminInstructor(id: string, hard: boolean = false) {
  const url = `${ApiRoutes.adminInstructor(id)}${hard ? "?hard=true" : ""}`;
  return apiFetch<{ success: boolean; message: string }>(url, {
    method: "DELETE",
  });
}

/**
 * Get students for an instructor as admin
 */
export async function getAdminInstructorStudents(id: string) {
  return apiFetch<{ students: AdminInstructorStudent[]; activeStudentCount: number }>(
    ApiRoutes.adminInstructorStudents(id)
  );
}

/**
 * Create a new instructor as admin
 */
export async function createAdminInstructor(data: {
  name: string;
  slug: string;
  email?: string;
  discordVoiceChannelUrl?: string;
  tagline?: string;
  bio?: string;
  specialties?: string[];
  background?: string[];
  profileImageUrl?: string;
  profileImageUploadPath?: string;
  portfolioImages?: string[];
  socials?: Record<string, string>;
  isActive?: boolean;
  isListed?: boolean;
  userId?: string | null;
  oneOnOneInventory?: number;
  groupInventory?: number;
  maxActiveStudents?: number;
  instructorId?: string | null;
  useKajabiCheckout?: boolean;
  kajabiCheckoutUrlOneOnOne?: string;
  kajabiCheckoutUrlGroup?: string;
}) {
  return apiFetch<{
    success: boolean;
    message: string;
    instructor: { id: string; name?: string; slug?: string; email?: string | null };
    /**
     * Whether the Clerk invitation was actually delivered. `false` with an
     * `invitationError` means the instructor record exists but nobody was
     * invited — the create flow must surface this, not discard it.
     */
    invitationSent?: boolean;
    invitationError?: string;
  }>(ApiRoutes.adminInstructors, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Upload an instructor image (profile, portfolio, or result)
 */
export async function uploadInstructorImage(formData: FormData) {
  return apiFetch<{
    success: boolean;
    url: string;
    storageId: string;
    path: string;
  }>(ApiRoutes.adminInstructorsUpload, {
    method: "POST",
    body: formData,
  });
}

/**
 * Create a testimonial for an instructor as admin
 */
export async function createAdminTestimonial(
  instructorId: string,
  data: { name: string; text: string }
) {
  return apiFetch<{ success: boolean; message?: string; testimonial?: { id: string; name: string; text: string; createdAt: string } }>(ApiRoutes.adminInstructorTestimonials(instructorId), {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Delete a testimonial for an instructor as admin
 */
export async function deleteAdminTestimonial(instructorId: string, testimonialId: string) {
  return apiFetch<{ success: boolean; message?: string }>(ApiRoutes.adminInstructorTestimonial(instructorId, testimonialId), {
    method: "DELETE",
  });
}

/**
 * Create a student result for an instructor as admin
 */
export async function createAdminStudentResult(
  instructorId: string,
  data: { imageUrl: string; imageUploadPath?: string; studentName?: string }
) {
  return apiFetch<{ success: boolean; message?: string; studentResult?: { id: string; imageUrl: string | null; imageUploadPath: string | null; studentName: string | null; createdAt: string } }>(ApiRoutes.adminInstructorStudentResults(instructorId), {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Delete a student result for an instructor as admin
 */
export async function deleteAdminStudentResult(instructorId: string, resultId: string) {
  return apiFetch<{ success: boolean; message?: string }>(ApiRoutes.adminInstructorStudentResult(instructorId, resultId), {
    method: "DELETE",
  });
}

/**
 * Backfill instructor images to Convex Storage
 */
export async function backfillInstructorImages(data: {
  baseUrl: string;
  includeStudentResults: boolean;
  dryRun: boolean;
  limit?: number;
}) {
  return apiFetch<{ success?: boolean; summary?: BackfillSummary; error?: string }>(ApiRoutes.adminInstructorsBackfillImages, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Admin students
 */

export type AdminStudentSessionPack = {
  id: string;
  instructorId: string;
  instructorName: string | null;
  instructorSlug: string | null;
  totalSessions: number;
  remainingSessions: number;
  purchasedAt: string;
  expiresAt: string | null;
  status: "active" | "depleted" | "expired" | "refunded";
};

/**
 * One enrollment (session pack holding a seat) for an instructor, as returned
 * by `GET /api/admin/instructors/[id]/students`. Backed by
 * `admin.getInstructorWithStudents`: packs without a seat reservation are
 * deliberately excluded, and session/seat state is per pack.
 */
export type AdminInstructorStudent = {
  userId: string;
  email: string | null;
  sessionPackId: string;
  totalSessions: number;
  remainingSessions: number;
  status: "active" | "depleted" | "expired" | "refunded";
  expiresAt: number | null;
  lastSessionCompletedAt: number | null;
  completedSessionCount: number;
  seatStatus: "active" | "grace" | "released";
  seatExpiresAt: number | null;
};

export type AdminStudentListItem = {
  userId: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  sessionPacks: AdminStudentSessionPack[];
};

/**
 * W5b — buyers whose packs are still under the `email:<address>` placeholder.
 */
export type AdminUnlinkedBuyer = {
  email: string;
  packCount: number;
  seatCount: number;
  workspaceCount: number;
  remainingSessions: number;
  totalSessions: number;
  oldestAt: number;
  sessionPackIds: string[];
  seatReservationIds: string[];
  workspaceIds: string[];
};

export type AdminUnlinkedBuyersResponse = {
  generatedAt: number;
  cutoff: number;
  totalEmails: number;
  totalPacks: number;
  totalSeats: number;
  truncated: boolean;
  /** The display limit cut the eligible groups in this window. */
  displayLimited: boolean;
  /** Set when a table's scan window was capped; pass it back to continue. */
  nextCursor: string | null;
  groups: AdminUnlinkedBuyer[];
};

export async function getAdminUnlinkedBuyers(afterEmail?: string) {
  const query = afterEmail
    ? `?afterEmail=${encodeURIComponent(afterEmail)}`
    : "";
  return apiFetch<AdminUnlinkedBuyersResponse>(
    `${ApiRoutes.adminUnlinkedBuyers}${query}`
  );
}

export async function linkAdminUnlinkedBuyer(email: string) {
  return apiFetch<{
    ok: boolean;
    email: string;
    clerkUserId: string;
    linked: { sessionPacks: number; seatReservations: number; workspaces: number };
  }>(ApiRoutes.adminUnlinkedBuyerLink, {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

export async function sendAdminUnlinkedBuyerClaimEmail(email: string) {
  return apiFetch<{ ok: boolean; mode: "signin" | "invitation" }>(
    ApiRoutes.adminUnlinkedBuyerClaim,
    {
      method: "POST",
      body: JSON.stringify({ email }),
    }
  );
}

/**
 * List students for admin
 */
export async function getAdminStudents(params?: {
  search?: string;
  includeInactive?: boolean;
  page?: number;
  pageSize?: number;
}) {
  const searchParams = new URLSearchParams();
  if (params?.search) searchParams.set("search", params.search);
  if (params?.includeInactive) searchParams.set("includeInactive", "true");
  if (params?.page) searchParams.set("page", params.page.toString());
  if (params?.pageSize) searchParams.set("pageSize", params.pageSize.toString());
  const query = searchParams.toString();
  return apiFetch<{
    items: AdminStudentListItem[];
    total: number;
    page: number;
    pageSize: number;
    /** Present when the API answered 206 because Convex failed. */
    degraded?: boolean;
  }>(
    `${ApiRoutes.adminStudents}${query ? `?${query}` : ""}`
  );
}

/**
 * Add sessions to a student as admin
 */
export async function addAdminStudentSessions(
  userId: string,
  data: {
    instructorId: string;
    totalSessions: number;
    expiresAt?: string;
  }
) {
  return apiFetch<{ success: boolean; sessionPack?: { id: string; userId: string; instructorId: string; totalSessions: number; remainingSessions: number; status: string; purchasedAt: string; expiresAt: string | null } }>(ApiRoutes.adminStudentSessions(userId), {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Admin edit of a session pack's counts and access-review date (HUC-194).
 * `expiresAt` is a YYYY-MM-DD date-only value, or null to clear it.
 */
export async function updateAdminSessionPack(
  packId: string,
  data: {
    totalSessions: number;
    remainingSessions: number;
    expiresAt: string | null;
    expectedTotalSessions: number;
    expectedRemainingSessions: number;
    expectedExpiresAt: number | null;
    reason: string;
  }
) {
  return apiFetch<{ success: boolean; sessionPack: unknown }>(ApiRoutes.adminPack(packId), {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

/**
 * Get sessions for a student as admin
 */
export async function getAdminStudentSessions(userId: string) {
  return apiFetch<{
    sessions: Array<{
      id: string;
      scheduledAt: number;
      status: string;
      sessionPackId: string;
      productTitle?: string;
      instructorName?: string;
      studentName?: string;
      studentEmail?: string;
    }>;
  }>(ApiRoutes.adminStudentSessions(userId));
}

/**
 * Admin products
 */

/**
 * List products for admin
 */
export async function getAdminProducts(params?: {
  search?: string;
  instructorId?: string;
  mentorshipType?: string;
  active?: string;
  page?: number;
  pageSize?: number;
}) {
  const searchParams = new URLSearchParams();
  if (params?.page) searchParams.set("page", params.page.toString());
  if (params?.pageSize) searchParams.set("pageSize", params.pageSize.toString());
  if (params?.search) searchParams.set("search", params.search);
  if (params?.instructorId) searchParams.set("instructorId", params.instructorId);
  if (params?.mentorshipType) searchParams.set("mentorshipType", params.mentorshipType);
  if (params?.active) searchParams.set("active", params.active);
  const query = searchParams.toString();
  return apiFetch<{ items: unknown[]; total: number; page: number; pageSize: number; error?: string }>(
    `${ApiRoutes.adminProducts}${query ? `?${query}` : ""}`
  );
}

/**
 * Get a single product for admin
 */
export async function getAdminProduct(id: string) {
  return apiFetch<unknown>(ApiRoutes.adminProduct(id));
}

/**
 * Delete a product as admin
 */
export async function deleteAdminProduct(id: string) {
  return apiFetch<{ success: boolean; message?: string }>(ApiRoutes.adminProduct(id), {
    method: "DELETE",
  });
}

/**
 * Admin orders
 */

export type AdminOrderPack = {
  id: string;
  instructorId: string;
  instructorName: string | null;
  instructorSlug: string | null;
  totalSessions: number;
  remainingSessions: number;
  status: string;
  expiresAt: number | null;
};

export type AdminOrder = {
  id: string;
  userId: string;
  userEmail: string | null;
  /** Resolved Clerk name for the buyer; null when no `users` row matches. */
  userName: string | null;
  status: string;
  provider: string;
  totalAmount: string;
  currency: string;
  fulfilmentState?: string | null;
  fulfilmentError?: string | null;
  checkoutAttempt?: number | null;
  createdAt: string;
  payments: {
    id: string;
    provider: string;
    providerPaymentId: string;
    amount: string;
    currency: string;
    status: string;
    refundedAmount: string | null;
    providerRefundIds?: string[];
  }[];
  /** Session packs created by this order's payments (what a refund affects). */
  packs?: AdminOrderPack[];
};

/**
 * List orders for admin
 */
export async function getAdminOrders(params?: {
  status?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}) {
  const searchParams = new URLSearchParams();
  if (params?.page) searchParams.set("page", params.page.toString());
  if (params?.pageSize) searchParams.set("pageSize", params.pageSize.toString());
  if (params?.status) searchParams.set("status", params.status);
  if (params?.search) searchParams.set("search", params.search);
  const query = searchParams.toString();
  return apiFetch<{ items: AdminOrder[]; total: number; page: number; pageSize: number }>(
    `${ApiRoutes.adminOrders}${query ? `?${query}` : ""}`
  );
}

/**
 * Process a refund as admin
 */
export async function createAdminRefund(data: {
  paymentId: string;
  refundType: "full" | "partial";
  amount?: string;
  reason: string;
  customReason?: string;
  /** Stable per-intent key; reuse it when retrying the same submission. */
  idempotencyKey?: string;
}) {
  return apiFetch<{
    success: boolean;
    message?: string;
    refund?: {
      paymentId: string;
      amount: string;
      currency: string;
      type: "full" | "partial";
      reason: string;
      customReason: string | null;
      providerRefundId: string | null;
      provider: string;
      /** True when a full refund also closed the pack/seat/workspace. */
      bookingClosedOut?: boolean;
    };
  }>(ApiRoutes.adminRefunds, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Admin student invitations
 */

export type Invitation = {
  id: string;
  email: string;
  instructorId: string;
  instructorName: string;
  instructorSlug: string;
  clerkInvitationId: string | null;
  expiresAt: string;
  status: "pending" | "accepted" | "expired" | "cancelled";
  createdAt: string;
};

/**
 * List student invitations
 */
export async function getAdminStudentInvitations(status?: string) {
  const params = new URLSearchParams();
  if (status && status !== "all") params.set("status", status);
  const query = params.toString();
  return apiFetch<{ items: Invitation[]; total: number; page: number; pageSize: number }>(
    `${ApiRoutes.adminStudentsInvite}${query ? `?${query}` : ""}`
  );
}

/**
 * Create a student invitation
 */
export async function createStudentInvitation(data: { email: string; instructorId: string }) {
  return apiFetch<{ success: boolean; invitationId?: string; invitationSent?: boolean }>(ApiRoutes.adminStudentsInvite, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Admin onboarding
 */

/**
 * Preview admin onboarding
 */
export async function previewAdminOnboarding(data: {
  email: string;
  instructors: { instructorId: string; sessionsPerInstructor: number; expiresAt?: number }[];
  isSeparateStudentRecord?: boolean;
  notes?: string;
  capacityOverrideReason?: string;
}) {
  return apiFetch<unknown>(ApiRoutes.adminStudentsOnboardPreview, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Submit admin onboarding
 */
export async function submitAdminOnboarding(data: {
  email: string;
  instructors: { instructorId: string; sessionsPerInstructor: number; expiresAt?: number }[];
  isSeparateStudentRecord?: boolean;
  notes?: string;
  capacityOverrideReason?: string;
  source?: string;
}) {
  return apiFetch<{
    onboardingId: string;
    status: "processing" | "failed";
    failureReason?: string;
    clerkInvitationId: string | null;
    perInstructor: {
      instructorId: string;
      workspaceId?: string;
      seatReservationId?: string;
      sessionPackId?: string;
      isRenewal: boolean;
      clerkInvitationId?: string;
    }[];
    existingWorkspaceIds: string[];
  }>(ApiRoutes.adminStudentsOnboard, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Retry an onboarding
 */
export async function retryAdminOnboarding(onboardingId: string) {
  return apiFetch<{
    onboardingId: string;
    status: "processing" | "failed";
    failureReason?: string;
    attemptCount?: number;
  }>(ApiRoutes.adminOnboardingRetry(onboardingId), {
    method: "POST",
  });
}

/**
 * Resend the Clerk invitation for an onboarding whose student never
 * received (or lost) the original signup email. See
 * apps/platform/app/api/admin/onboardings/[id]/resend-invitation/route.ts
 * for the full flow — this wrapper is the typed client-side handle.
 */
export async function resendAdminOnboardingInvitation(onboardingId: string) {
  return apiFetch<{
    onboardingId: string;
    status: "queued" | "processing" | "failed" | "cancelled";
    failureReason?: string;
    previousInvitationIds: string[];
    newInvitationId: string;
  }>(ApiRoutes.adminOnboardingResendInvitation(onboardingId), {
    method: "POST",
  });
}

/**
 * Resend the Clerk invitation for a single pending student invitation.
 *
 * PR-B (Issue 3) — calls the new HTTP route at
 * apps/platform/app/api/admin/students/invitations/[id]/resend/route.ts.
 * The route mutates the existing `studentInvitations` row in place; we
 * never create a second row. Terminal statuses (`accepted`, `cancelled`)
 * are refused at the route layer with HTTP 409.
 */
export async function resendStudentInvitation(invitationId: string) {
  return apiFetch<{
    invitationId: string;
    previousClerkInvitationId: string | null;
    newClerkInvitationId: string;
    expiresAt: number;
    previousStatus: string;
    newStatus: "pending";
  }>(ApiRoutes.adminStudentInvitationResend(invitationId), {
    method: "POST",
  });
}

/**
 * Cancel a pending student invitation AND revoke the live Clerk signup
 * link so the recipient cannot still sign up.
 *
 * PR-B (Issue 3) round-1 Greptile fix (P1 #4264777494): the first
 * iteration of Cancel flipped `studentInvitations.status` to
 * `cancelled` via a direct Convex mutation from the React component —
 * but that left the Clerk invitation active, so the recipient could
 * still complete Clerk `SignUp`. Status flips from the client can't
 * revoke Clerk; only a Node route handler can. This wrapper calls the
 * new HTTP route at
 * apps/platform/app/api/admin/students/invitations/[id]/cancel/route.ts
 * which revokes Clerk FIRST then patches the Convex row.
 *
 * Idempotent on already-cancelled (`newStatus === previousStatus`).
 * Refuses on `accepted` with HTTP 409 ("cannot orphan a real account").
 */
export async function cancelStudentInvitation(invitationId: string) {
  return apiFetch<{
    invitationId: string;
    previousClerkInvitationId: string | null;
    previousStatus: string;
    newStatus: "cancelled" | string;
  }>(ApiRoutes.adminStudentInvitationCancel(invitationId), {
    method: "POST",
  });
}

/**
 * Admin workspaces
 */

/**
 * List workspaces for admin
 */
export async function getAdminWorkspaces(params?: { type?: string; numItems?: number; cursor?: string }) {
  const searchParams = new URLSearchParams();
  if (params?.type) searchParams.set("type", params.type);
  if (params?.numItems) searchParams.set("numItems", params.numItems.toString());
  if (params?.cursor) searchParams.set("cursor", params.cursor);
  const query = searchParams.toString();
  return apiFetch<{ items: unknown[]; continueCursor: string | null; isDone: boolean }>(
    `${ApiRoutes.adminWorkspaces}${query ? `?${query}` : ""}`
  );
}

/**
 * Get a workspace for admin
 */
export async function getAdminWorkspace(id: string) {
  return apiFetch<unknown>(ApiRoutes.adminWorkspace(id));
}

/**
 * Update a workspace as admin
 */
export async function updateAdminWorkspace(
  id: string,
  data: { name?: string; description?: string; isPublic?: boolean }
) {
  return apiFetch<unknown>(ApiRoutes.adminWorkspace(id), {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

/**
 * Delete a workspace as admin
 */
export async function deleteAdminWorkspace(id: string) {
  return apiFetch<{ success: boolean }>(ApiRoutes.adminWorkspace(id), {
    method: "DELETE",
  });
}

/**
 * Update workspace members as admin
 */
export async function updateAdminWorkspaceMembers(
  id: string,
  data: { newOwnerId?: string; newInstructorId?: string | null }
) {
  return apiFetch<unknown>(ApiRoutes.adminWorkspaceMembers(id), {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

/**
 * Create an admin-student workspace
 */
export async function createAdminStudentWorkspace(data: {
  studentUserId: string;
  name?: string;
  description?: string;
  isPublic?: boolean;
}) {
  return apiFetch<{ id: string; name: string; description: string | null; type: string; ownerId: string }>(ApiRoutes.adminWorkspaceAdminStudent, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Create an admin-instructor workspace
 */
export async function createAdminInstructorWorkspace(data: {
  instructorId: string;
  name?: string;
  description?: string;
  isPublic?: boolean;
}) {
  return apiFetch<{ id: string; name: string; description: string | null; type: string; instructorId: string }>(ApiRoutes.adminWorkspaceAdminInstructor, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * Admin stats
 */

export type AdminStats = {
  totalActiveStudents: number;
  revenueThisMonth: number;
  revenueLastMonth: number;
  revenueChange: number;
  revenueThisYear: number;
  hasRevenueData: boolean;
  hasStudentData: boolean;
  hasHistoricalRevenue: boolean;
};

/**
 * Get admin dashboard stats
 */
export async function getAdminStats() {
  return apiFetch<AdminStats>(ApiRoutes.adminStats);
}

/**
 * Admin audit logs
 */

/**
 * List admin audit logs
 */
export async function getAdminAuditLogs(params?: { numItems?: number; cursor?: string }) {
  const searchParams = new URLSearchParams();
  if (params?.numItems) searchParams.set("numItems", params.numItems.toString());
  if (params?.cursor) searchParams.set("cursor", params.cursor);
  const query = searchParams.toString();
  return apiFetch<{ items: unknown[]; continueCursor: string | null; isDone: boolean }>(
    `${ApiRoutes.adminAuditLogs}${query ? `?${query}` : ""}`
  );
}

/**
 * Bookings
 */

export type GoogleBooking = {
  id: string;
  startUtc: number;
  endUtc: number;
  status: "pending" | "confirmed" | "canceled" | "completed";
};

/**
 * Get the current user's Google Calendar bookings
 */
export async function getMyBookings() {
  return apiFetch<{ success: boolean; bookings: GoogleBooking[] }>(ApiRoutes.bookingsMe);
}

/**
 * Discord
 */

/**
 * Sync the current user's Discord role
 */
export async function syncDiscordRole() {
  return apiFetch<{ success: boolean }>(ApiRoutes.userDiscordSyncRole, {
    method: "POST",
  });
}

/**
 * Sync the current user's instructor role
 */
export async function syncInstructorRole() {
  return apiFetch<{ success: boolean }>(ApiRoutes.instructorSyncRole, {
    method: "POST",
  });
}

/**
 * Backfill summary
 */

export type BackfillSummary = {
  processedInstructors: number;
  processedPortfolioImages: number;
  processedStudentResults: number;
  skipped: number;
  errors: Array<{ kind: string; id: string; message: string }>;
};
