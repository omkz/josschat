import { describe, expect, it } from "vitest";
import type { CameraErrorReason, CameraState } from "../../engines/camera/cameraController";
import { describeCameraStatus } from "./cameraStatus";

const ALL_STATES: CameraState[] = ["idle", "requesting", "active", "denied", "unavailable", "lost", "stopped"];

describe("describeCameraStatus", () => {
  it("gives every state a distinct, non-empty label and an announcement that contains it", () => {
    const labels = ALL_STATES.map((state) => {
      const view = describeCameraStatus(state, null);
      expect(view.stateLabel).not.toBe("");
      expect(view.message).not.toBe("");
      expect(view.announcement).toContain(view.stateLabel.toLowerCase());
      expect(view.announcement).toContain(view.message);
      return view.stateLabel;
    });
    expect(new Set(labels).size).toBe(ALL_STATES.length);
  });

  it("offers start while idle or stopped, and stop only while requesting or active", () => {
    expect(describeCameraStatus("idle", null)).toMatchObject({ primaryAction: "start", canStop: false });
    expect(describeCameraStatus("stopped", null)).toMatchObject({ primaryAction: "start", canStop: false });
    expect(describeCameraStatus("requesting", null)).toMatchObject({ primaryAction: null, canStop: true });
    expect(describeCameraStatus("active", null)).toMatchObject({ primaryAction: null, canStop: true });
  });

  it("names the denial, explains how to re-enable access and offers retry (2.3)", () => {
    const view = describeCameraStatus("denied", { reason: "permission-denied", errorName: "NotAllowedError" });
    expect(view.message).toMatch(/denied/i);
    expect(view.message).toMatch(/site settings/i);
    expect(view.message).toMatch(/allow/i);
    expect(view.primaryAction).toBe("retry");
    expect(view.tone).toBe("error");
  });

  it("shows a 'no camera found' message (2.4)", () => {
    const view = describeCameraStatus("unavailable", { reason: "no-device", errorName: "NotFoundError" });
    expect(view.message).toMatch(/no camera found/i);
  });

  it("shows a distinct busy message with retry (2.5)", () => {
    const busy = describeCameraStatus("unavailable", { reason: "busy", errorName: "NotReadableError" });
    const failed = describeCameraStatus("unavailable", { reason: "failed", errorName: null });
    expect(busy.message).toMatch(/in use by another app/i);
    expect(busy.primaryAction).toBe("retry");
    expect(failed.primaryAction).toBe("retry");
    expect(failed.message).not.toBe(busy.message);
  });

  it("says HTTPS is required on an insecure origin and offers no pointless retry (2.6)", () => {
    const view = describeCameraStatus("unavailable", { reason: "insecure-origin", errorName: null });
    expect(view.message).toMatch(/requires HTTPS/);
    expect(view.primaryAction).toBeNull();
  });

  it("gives each error reason its own message", () => {
    const reasons: CameraErrorReason[] = ["permission-denied", "no-device", "busy", "insecure-origin", "unsupported", "failed"];
    const messages = reasons.map((reason) => describeCameraStatus("unavailable", { reason, errorName: null }).message);
    expect(new Set(messages).size).toBe(reasons.length);
  });

  it("offers retry after an unexpected track loss (2.9)", () => {
    expect(describeCameraStatus("lost", null)).toMatchObject({ primaryAction: "retry", canStop: false, tone: "error" });
  });

  it("falls back to a sensible message when an error state has no error detail", () => {
    expect(describeCameraStatus("denied", null).message).toMatch(/denied/i);
    expect(describeCameraStatus("unavailable", null).primaryAction).toBe("retry");
  });
});
