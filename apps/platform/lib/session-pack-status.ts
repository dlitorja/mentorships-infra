/**
 * Student-facing session-pack status. `expired` is deliberately not rendered
 * as "Expired": sessions never expire (D-2). A pack whose access review date
 * passed still holds its sessions; when the seat is released the pack is
 * labelled "Seat released", and a fully used pack is "All sessions used".
 */
export type SessionPackStatus = "active" | "depleted" | "expired" | "refunded";

export function sessionPackStatusLabel(status: string): string {
  switch (status) {
    case "active":
      return "Active";
    case "depleted":
      return "All sessions used";
    case "expired":
      return "Seat released";
    case "refunded":
      return "Refunded";
    default:
      return status;
  }
}
