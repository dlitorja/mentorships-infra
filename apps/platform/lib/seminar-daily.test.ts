import { describe, expect, it } from "vitest";
import {
  SEMINAR_ROLE_CAPABILITIES,
  buildSeminarDailyRoomProperties,
  buildSeminarMeetingTokenInput,
  resolveSeminarParticipantRole,
  seminarVideoRoomName,
} from "./seminar-daily";

describe("seminar Daily permission design", () => {
  it("maps host/moderator to owner and attendee to non-owner, with no recording", () => {
    expect(SEMINAR_ROLE_CAPABILITIES.host.dailyIsOwner).toBe(true);
    expect(SEMINAR_ROLE_CAPABILITIES.moderator.dailyIsOwner).toBe(true);
    expect(SEMINAR_ROLE_CAPABILITIES.attendee.dailyIsOwner).toBe(false);
    expect(SEMINAR_ROLE_CAPABILITIES.host.canStartCloudRecording).toBe(false);
    expect(SEMINAR_ROLE_CAPABILITIES.moderator.canStartCloudRecording).toBe(false);
    expect(SEMINAR_ROLE_CAPABILITIES.attendee.canStartCloudRecording).toBe(false);

    for (const role of ["host", "moderator", "attendee"] as const) {
      const token = buildSeminarMeetingTokenInput({
        roomName: "seminar-sem_1",
        userId: "user_1",
        userName: "Test User",
        role,
      });
      expect(token.isOwner).toBe(role !== "attendee");
      expect(token.startCloudRecording).toBe(false);
      expect(token.ttlSeconds).toBe(2 * 60 * 60);
    }
    expect(() =>
      buildSeminarMeetingTokenInput({
        roomName: "seminar-sem_1",
        userId: "user_1",
        userName: "Test User",
        role: "host",
        startCloudRecording: true,
      })
    ).toThrow("not enabled");
  });

  it("resolves role only from trusted server facts and validates room names", () => {
    expect(resolveSeminarParticipantRole({ isAdminOrHost: true, isModerator: true })).toBe("host");
    expect(resolveSeminarParticipantRole({ isAdminOrHost: false, isModerator: true })).toBe("moderator");
    expect(resolveSeminarParticipantRole({ isAdminOrHost: false, isModerator: false })).toBe("attendee");
    expect(seminarVideoRoomName("sem_123")).toBe("seminar-sem_123");
    expect(() => seminarVideoRoomName("../bad")).toThrow("Invalid seminar id");
  });

  it("builds private non-recording room properties with clamped capacity", () => {
    const props = buildSeminarDailyRoomProperties({
      capacity: 500,
      nowSeconds: 1000,
    });
    expect(props).toMatchObject({
      enable_chat: false,
      enable_screenshare: true,
      enable_recording: false,
      enable_knocking: true,
      max_participants: 300,
      exp: 1000 + 24 * 60 * 60,
      eject_at_room_exp: true,
      eject_after_elapsed: 4 * 60 * 60,
    });
    expect(buildSeminarDailyRoomProperties({ capacity: 1 }).max_participants).toBe(2);
  });
});
