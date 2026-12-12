import { afterEach, describe, expect, it, vi } from "vitest";

import {
  classifyScreenShareFailure,
  isScreenSharePickerDismissal,
  isScreenShareSupported,
  isTouchPrimaryDevice,
  screenSharePermissionGuidance,
} from "@/lib/video/screen-share-support";

/**
 * `isScreenShareSupported` gates the tap-time screen-share check in
 * `useVideoCall`. It must answer `false` for the exact shapes that Daily
 * treats as a silent no-op: no `mediaDevices` (insecure origin), and
 * `mediaDevices` without `getDisplayMedia` (iPadOS < 27, Android).
 */
describe("isScreenShareSupported", () => {
  const originalMediaDevices = Object.getOwnPropertyDescriptor(
    navigator,
    "mediaDevices"
  );

  const setMediaDevices = (value: unknown): void => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value,
    });
  };

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalMediaDevices) {
      Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
    } else {
      delete (navigator as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  it("returns false when mediaDevices is unavailable (insecure origin)", () => {
    setMediaDevices(undefined);
    expect(isScreenShareSupported()).toBe(false);
  });

  it("returns false when getDisplayMedia is missing (iPadOS < 27, Android)", () => {
    setMediaDevices({ getUserMedia: vi.fn() });
    expect(isScreenShareSupported()).toBe(false);
  });

  it("returns true when getDisplayMedia is a function (desktop, iPadOS 27+)", () => {
    setMediaDevices({ getDisplayMedia: vi.fn() });
    expect(isScreenShareSupported()).toBe(true);
  });
});

/**
 * `isTouchPrimaryDevice` only decides whether the screen-share watchdog
 * is armed, so a false positive costs a spurious toast while a slow user
 * is still picking a window. iPadOS Safari reports a desktop "Macintosh"
 * user agent, so touch points are the signal that matters most.
 */
describe("isTouchPrimaryDevice", () => {
  const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
    navigator,
    "maxTouchPoints"
  );
  const originalUserAgent = Object.getOwnPropertyDescriptor(
    navigator,
    "userAgent"
  );

  const setMaxTouchPoints = (value: number): void => {
    Object.defineProperty(navigator, "maxTouchPoints", {
      configurable: true,
      value,
    });
  };

  const setUserAgent = (value: string): void => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value,
    });
  };

  afterEach(() => {
    if (originalMaxTouchPoints) {
      Object.defineProperty(
        navigator,
        "maxTouchPoints",
        originalMaxTouchPoints
      );
    } else {
      delete (navigator as { maxTouchPoints?: unknown }).maxTouchPoints;
    }
    if (originalUserAgent) {
      Object.defineProperty(navigator, "userAgent", originalUserAgent);
    }
  });

  it("returns true for an iPad reporting a desktop Mac user agent", () => {
    setMaxTouchPoints(5);
    setUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15"
    );
    expect(isTouchPrimaryDevice()).toBe(true);
  });

  it("returns true for an Android tablet", () => {
    setMaxTouchPoints(0);
    setUserAgent(
      "Mozilla/5.0 (Linux; Android 15; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
    );
    expect(isTouchPrimaryDevice()).toBe(true);
  });

  it("returns false for a desktop browser", () => {
    setMaxTouchPoints(0);
    setUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15"
    );
    expect(isTouchPrimaryDevice()).toBe(false);
  });

  it("returns false for a Windows touchscreen laptop", () => {
    setMaxTouchPoints(10);
    setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
    );
    expect(isTouchPrimaryDevice()).toBe(false);
  });
});

/**
 * `isScreenSharePickerDismissal` now only treats a deliberate
 * `AbortError` as a cancellation. Safari also uses `NotAllowedError`
 * for a real permission block; treating that as a dismissal is what
 * made the Dec 11 screenshare failure silent.
 */
describe("screen-share failure classification", () => {
  it("treats only AbortError as a dismissal", () => {
    expect(
      isScreenSharePickerDismissal(new DOMException("aborted", "AbortError"))
    ).toBe(true);
    expect(
      isScreenSharePickerDismissal(
        new DOMException("denied", "NotAllowedError")
      )
    ).toBe(false);
  });

  it("classifies a permission block as permission-blocked", () => {
    expect(
      classifyScreenShareFailure(
        new DOMException("Permission denied", "NotAllowedError")
      )
    ).toBe("permission-blocked");
    expect(
      classifyScreenShareFailure(new DOMException("blocked", "SecurityError"))
    ).toBe("permission-blocked");
    expect(
      classifyScreenShareFailure(
        new Error("getDisplayMedia: screen recording permission denied")
      )
    ).toBe("permission-blocked");
  });

  it("classifies device and unsupported failures separately", () => {
    expect(
      classifyScreenShareFailure(new DOMException("gone", "NotFoundError"))
    ).toBe("device-unavailable");
    expect(
      classifyScreenShareFailure(new DOMException("not supported", "NotSupportedError"))
    ).toBe("unknown");
    expect(
      classifyScreenShareFailure(new Error("screen sharing is not supported"))
    ).toBe("unsupported");
    expect(classifyScreenShareFailure(new Error("boom"))).toBe("unknown");
    expect(classifyScreenShareFailure(null)).toBe("unknown");
    expect(
      classifyScreenShareFailure(
        new Error("No screen-share event within the watchdog window")
      )
    ).toBe("unknown");
    expect(
      classifyScreenShareFailure(
        new Error("getDisplayMedia is not available in this browser")
      )
    ).toBe("unsupported");
  });

  it("gives an actionable permission path for the current OS", () => {
    expect(screenSharePermissionGuidance()).toMatch(
      /System Settings|Privacy & security|desktop|site permissions|iPad/
    );
  });

  it("sends an iPad to Settings, not macOS System Settings", () => {
    const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    const originalTouch = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints");
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/27.0 Safari/605.1.15",
    });
    Object.defineProperty(navigator, "maxTouchPoints", {
      configurable: true,
      value: 5,
    });
    try {
      expect(screenSharePermissionGuidance()).toContain("On iPad");
      expect(screenSharePermissionGuidance()).not.toContain("System Settings");
    } finally {
      if (originalUserAgent) {
        Object.defineProperty(navigator, "userAgent", originalUserAgent);
      }
      if (originalTouch) {
        Object.defineProperty(navigator, "maxTouchPoints", originalTouch);
      }
    }
  });
});
