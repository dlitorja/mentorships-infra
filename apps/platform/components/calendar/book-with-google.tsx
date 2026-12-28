"use client";

import React from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiFetchError, fetchInstructorAvailability, createBooking, createBookingSeries, notifyBooking } from "@/lib/queries/api-client";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { CalendarSlotPicker } from "./calendar-slot-picker";
import { Id } from "@/convex/_generated/dataModel";

function addHours(dateIso: string, hours: number): string {
  const d = new Date(dateIso);
  d.setHours(d.getHours() + hours);
  return d.toISOString();
}

function getPartialSeriesRateLimit(
  data: unknown,
): { created: number; skipped: number; summaryQueued: boolean } | null {
  if (typeof data !== "object" || data === null) return null;
  if (Reflect.get(data, "partial") !== true) return null;
  const created = Reflect.get(data, "created");
  const skipped = Reflect.get(data, "skipped");
  return {
    created: typeof created === "number" ? created : 0,
    skipped: typeof skipped === "number" ? skipped : 0,
    summaryQueued: Reflect.get(data, "summaryQueued") === true,
  };
}

type Pack = { id: Id<"sessionPacks">; instructorId: Id<"instructors"> };

/**
 * Student-facing booking component that fetches live Google Calendar availability
 * and creates a booking with optional weekly series for recurring sessions.
 *
 * @param instructorId - Pre-selected instructor ID (optional)
 * @param packs - Array of session pack options with instructor IDs for a multi-instructor selector (optional)
 */
export function BookWithGoogle({ instructorId, packs }: { instructorId?: Id<"instructors">; packs?: Pack[] }) {
  const [selectedInstructorId, setSelectedInstructorId] = React.useState<Id<"instructors"> | null>(
    instructorId || packs?.[0]?.instructorId || null
  );
  const start = React.useMemo(() => new Date().toISOString(), []);
  const [windowDays, setWindowDays] = React.useState<7 | 14>(7);
  const end = React.useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() + windowDays);
    return d.toISOString();
  }, [windowDays]);

  const [studentName, setStudentName] = React.useState("");
  const [bookingInFlightIso, setBookingInFlightIso] = React.useState<string | null>(null);
  const [selectedSlot, setSelectedSlot] = React.useState<string | null>(null);

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["availability", selectedInstructorId, start, end, 60],
    queryFn: () => fetchInstructorAvailability(selectedInstructorId!, start, end, 60),
    enabled: !!selectedInstructorId,
  });

  async function book() {
    const slotIso = selectedSlot;
    if (!slotIso) return;
    try {
      setBookingInFlightIso(slotIso);
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      // Create the initial booking with notifications suppressed to avoid duplicates.
      // If the weekly series creation succeeds, a single consolidated summary will be sent.
      const json = await createBooking({
        instructorId: selectedInstructorId!,
        start: slotIso,
        end: addHours(slotIso, 1),
        timezone,
        studentName: studentName || "Student",
        suppressNotifications: true,
      });
      if (json?.success) {
        toast.success("Booked. Invite sent; Discord link is in the event. For changes, contact your instructor in your workspace (24-hour notice encouraged).");
        // Attempt weekly series for 3 future weeks by default (4-session program)
        let seriesOk = false;
        try {
          const seriesJson = await createBookingSeries({
            instructorId: selectedInstructorId!,
            start: slotIso,
            timezone,
            weeks: 3,
            studentName: studentName || "Student",
          });
          if (seriesJson?.success) {
            seriesOk = true;
            const created = seriesJson.created ?? 0;
            const skipped = seriesJson.skipped ?? 0;
            if (created > 0 || skipped > 0) {
              toast.success(
                `We also reserved ${created} future weekly ${created === 1 ? "session" : "sessions"}${
                  skipped > 0 ? `; ${skipped} week${skipped === 1 ? "" : "s"} skipped due to conflicts` : ""
                }.`
              );
            }
          } else {
            toast.error(seriesJson?.error || "Failed to create weekly reservations");
          }
        } catch (e) {
          const partial =
            e instanceof ApiFetchError && e.status === 429
              ? getPartialSeriesRateLimit(e.data)
              : null;
          if (partial) {
            // If the route queued the consolidated summary for the initial
            // booking plus any confirmed weeks, skip the single-booking
            // fallback. If the summary trigger failed, keep the fallback.
            seriesOk = partial.summaryQueued;
            if (partial.created > 0) {
              toast.error(
                `Reserved ${partial.created} future weekly ${partial.created === 1 ? "session" : "sessions"} before a booking rate limit stopped the rest. Please try again later for the remaining weeks.`
              );
            } else {
              toast.error(
                "Weekly reservations were rate-limited. Please try again later."
              );
            }
            if (!partial.summaryQueued) {
              console.error("Weekly series summary was not queued; falling back to single notification.");
            }
          } else {
            console.error("Failed to create weekly series; falling back to single notification:", e);
          }
        }
        if (!seriesOk) {
          // Fallback: ensure at least one confirmation email goes out
          const bookingId = json?.booking?._id || json?.booking?.id;
          if (bookingId) {
            try {
              await notifyBooking({ bookingId });
            } catch (e) {
              console.error("Failed to send fallback booking notification:", e);
            }
          }
        }
        // Refetch availability to reflect booking
        void refetch();
        setSelectedSlot(null);
      } else {
        toast.error(json?.error || "Failed to create booking");
      }
    } catch (e) {
      if (e instanceof ApiFetchError) {
        if (e.status === 409) {
          toast.error("Slot no longer available. Please pick another.");
        } else if (e.status === 502) {
          toast.error(typeof e.data === "object" && e.data !== null && "error" in e.data && typeof e.data.error === "string" ? e.data.error : "Calendar provider error. Try again later.");
        } else {
          toast.error(typeof e.data === "object" && e.data !== null && "error" in e.data && typeof e.data.error === "string" ? e.data.error : "Failed to create booking");
        }
      } else {
        toast.error("Unexpected error while booking");
      }
    } finally {
      setBookingInFlightIso(null);
    }
  }

  const slots: string[] = data?.availableSlots ?? [];
  const info = data?.truncated ? "Showing first 500 slots" : undefined;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Book With Google</CardTitle>
        <CardDescription>
          Checks live Google availability and creates a calendar event with your invite.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {/* Window controls and consistency explanation */}
        <div className="flex flex-col gap-3">
          <div>
            <label className="text-sm font-medium">Time window</label>
            <div className="mt-1 inline-flex rounded-md border overflow-hidden">
              <button
                type="button"
                className={`px-3 py-1.5 text-sm ${windowDays === 7 ? "bg-primary text-primary-foreground" : "bg-background"}`}
                onClick={() => setWindowDays(7)}
              >
                7 days
              </button>
              <button
                type="button"
                className={`px-3 py-1.5 text-sm border-l ${windowDays === 14 ? "bg-primary text-primary-foreground" : "bg-background"}`}
                onClick={() => setWindowDays(14)}
              >
                14 days
              </button>
            </div>
          </div>

          <div>
            <div className="text-sm font-medium">Consistency</div>
            <p className="text-xs text-muted-foreground mt-1">
              The system will try to reserve this same day and time to keep consistency and momentum. If a specific week isn’t available, we’ll skip it and you can pick another time later. We suggest contacting your instructor in your workspace to reschedule individual sessions.
            </p>
            <p className="text-xs text-muted-foreground mt-1">All sessions are 60 minutes.</p>
          </div>
        </div>

        {packs && packs.length > 0 && (
          <div>
            <label className="text-sm font-medium">Instructor</label>
            <select
              className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
              value={selectedInstructorId || ""}
              onChange={(e) => setSelectedInstructorId((e.target.value || null) as Id<"instructors"> | null)}
            >
              {packs.map((p) => (
                <option key={p.id} value={p.instructorId}>{p.instructorId}</option>
              ))}
            </select>
          </div>
        )}
        <div>
          <label className="text-sm font-medium">Your name (shown to instructor)</label>
          <input
            className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
            value={studentName}
            placeholder="Your name"
            onChange={(e) => setStudentName(e.target.value)}
          />
        </div>

        {error && (
          <p className="text-sm text-red-600">
            {(error as Error).message || "Failed to load availability"}
          </p>
        )}
        {info && <p className="text-xs text-muted-foreground">{info}</p>}

        {!selectedInstructorId ? (
          <p className="text-sm text-muted-foreground">Select an instructor to view availability.</p>
        ) : isLoading ? (
          <p className="text-sm text-muted-foreground">Loading availability…</p>
        ) : slots.length === 0 ? (
          <p className="text-sm text-muted-foreground">No available slots in the next {windowDays} days.</p>
        ) : (
          <div className="space-y-4">
            <CalendarSlotPicker
              slots={slots}
              selectedSlot={selectedSlot}
              onSelectSlot={(iso) => {
                setSelectedSlot(iso);
              }}
              onNavigate={() => {
                setSelectedSlot(null);
              }}
            />
            {selectedSlot && (
              <div className="flex items-center gap-3 border-t pt-4">
                <p className="text-sm text-muted-foreground">
                  Selected:{" "}
                  <span className="font-medium text-foreground">
                    {new Date(selectedSlot).toLocaleString("en-US", {
                      weekday: "long",
                      month: "long",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </span>
                </p>
                <Button
                  onClick={() => book()}
                  disabled={Boolean(bookingInFlightIso)}
                  aria-busy={Boolean(bookingInFlightIso)}
                >
                  {bookingInFlightIso ? (
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Booking…
                    </span>
                  ) : (
                    "Confirm Booking"
                  )}
                </Button>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
