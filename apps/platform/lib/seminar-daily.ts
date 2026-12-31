import {
  DAILY_MAX_RECORDING_SECONDS,
  DAILY_ROOM_EXPIRY_SECONDS,
  type CreateMeetingTokenInput,
} from "./daily";
import { SEMINAR_MAX_CAPACITY } from "../../../convex/lib/seminarPolicy";

export type SeminarParticipantRole = "host" | "moderator" | "attendee";

export type SeminarRoleCapabilities = {
  /** Daily only has a binary owner/participant token model today. */
  dailyIsOwner: boolean;
  canManageRoom: boolean;
  canAdmitFromWaitingRoom: boolean;
  canMuteParticipants: boolean;
  canShareScreen: boolean;
  /** Recording is intentionally outside the first seminar slice. */
  canStartCloudRecording: boolean;
};

/**
 * Server-side permission matrix for Seminar MVP. Host and moderator receive
 * Daily owner-level controls only while seminar cloud recording is disabled
 * and `startCloudRecording` is refused for every role. Attendees are
 * non-owner participants. Never resolve a role from client input.
 */
export const SEMINAR_ROLE_CAPABILITIES: Record<
  SeminarParticipantRole,
  SeminarRoleCapabilities
> = {
  host: {
    dailyIsOwner: true,
    canManageRoom: true,
    canAdmitFromWaitingRoom: true,
    canMuteParticipants: true,
    canShareScreen: true,
    canStartCloudRecording: false,
  },
  moderator: {
    dailyIsOwner: true,
    canManageRoom: true,
    canAdmitFromWaitingRoom: true,
    canMuteParticipants: true,
    canShareScreen: true,
    canStartCloudRecording: false,
  },
  attendee: {
    dailyIsOwner: false,
    canManageRoom: false,
    canAdmitFromWaitingRoom: false,
    canMuteParticipants: false,
    canShareScreen: true,
    canStartCloudRecording: false,
  },
};

export const SEMINAR_MEETING_TOKEN_TTL_SECONDS = 2 * 60 * 60;
const MIN_TOKEN_TTL_SECONDS = 60;
const MAX_TOKEN_TTL_SECONDS = DAILY_ROOM_EXPIRY_SECONDS;

export function isSeminarParticipantRole(
  value: unknown
): value is SeminarParticipantRole {
  return value === "host" || value === "moderator" || value === "attendee";
}

/**
 * Resolve role from trusted server-side facts only. Keep the inputs explicit
 * so no request body/query role is ever read here.
 */
export function resolveSeminarParticipantRole(input: {
  isAdminOrHost: boolean;
  isModerator: boolean;
}): SeminarParticipantRole {
  if (input.isAdminOrHost) return "host";
  if (input.isModerator) return "moderator";
  return "attendee";
}

export function seminarVideoRoomName(seminarId: string): string {
  const id = seminarId.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error("Invalid seminar id for Daily room name");
  }
  return `seminar-${id}`;
}

export function buildSeminarDailyRoomProperties(input: {
  capacity: number;
  nowSeconds?: number;
  timezone?: string;
}): Record<string, unknown> {
  const maxParticipants = Math.max(
    2,
    Math.min(SEMINAR_MAX_CAPACITY, Math.trunc(input.capacity))
  );
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  return {
    enable_chat: false,
    enable_screenshare: true,
    enable_recording: false,
    enable_emoji_reactions: true,
    enable_hand_raising: true,
    enable_knocking: true,
    max_participants: maxParticipants,
    exp: nowSeconds + DAILY_ROOM_EXPIRY_SECONDS,
    eject_at_room_exp: true,
    eject_after_elapsed: DAILY_MAX_RECORDING_SECONDS,
  };
}

export function buildSeminarMeetingTokenInput(input: {
  roomName: string;
  userId: string;
  userName: string;
  role: SeminarParticipantRole;
  ttlSeconds?: number;
  startCloudRecording?: boolean;
}): CreateMeetingTokenInput {
  if (!isSeminarParticipantRole(input.role)) {
    throw new Error("Invalid seminar participant role");
  }
  const capabilities = SEMINAR_ROLE_CAPABILITIES[input.role];
  if (input.startCloudRecording) {
    throw new Error("Seminar cloud recording is not enabled in the first slice");
  }
  const requestedTtl =
    input.ttlSeconds ?? SEMINAR_MEETING_TOKEN_TTL_SECONDS;
  const ttlSeconds = Math.max(
    MIN_TOKEN_TTL_SECONDS,
    Math.min(MAX_TOKEN_TTL_SECONDS, Math.trunc(requestedTtl))
  );
  return {
    roomName: input.roomName,
    userId: input.userId,
    userName: input.userName,
    isOwner: capabilities.dailyIsOwner,
    ttlSeconds,
    startCloudRecording: false,
  };
}
