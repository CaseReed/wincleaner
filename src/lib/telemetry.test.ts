import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  INSTALL_ID_KEY,
  TELEMETRY_KEY,
  installId,
  isInstallId,
  keepInstallId,
  mayReportAtStartup,
  readTelemetry,
  telemetryEnabled,
  writeTelemetry,
} from "./telemetry";

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("the usage statistics preference", () => {
  it("is unanswered on a first launch, and on when shown the switch", () => {
    expect(readTelemetry()).toBeNull();
    expect(telemetryEnabled(null)).toBe(true);
    // Never sent before the card has been shown.
    expect(mayReportAtStartup(null)).toBe(false);
  });

  it("sends once the card has been shown, unless turned off", () => {
    expect(mayReportAtStartup("notified")).toBe(true);
    expect(mayReportAtStartup("on")).toBe(true);
    expect(mayReportAtStartup("off")).toBe(false);
    expect(telemetryEnabled("off")).toBe(false);
  });

  it("reads anything unknown as never shown", () => {
    localStorage.setItem(TELEMETRY_KEY, "true");
    expect(readTelemetry()).toBeNull();
  });

  it("is off when storage cannot be read", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(readTelemetry()).toBe("off");
  });

  it("forgets the identifier when turned off", () => {
    keepInstallId(ID);
    writeTelemetry("off");
    expect(localStorage.getItem(TELEMETRY_KEY)).toBe("off");
    expect(localStorage.getItem(INSTALL_ID_KEY)).toBeNull();
  });
});

describe("the install identifier", () => {
  it("is a fresh random UUID until one has been kept", () => {
    const first = installId();
    expect(first.isNew).toBe(true);
    expect(isInstallId(first.id)).toBe(true);
    expect(installId().id).not.toBe(first.id);
    keepInstallId(first.id);
    expect(installId()).toEqual({ id: first.id, isNew: false });
  });

  it("replaces a stored value that is not a UUID", () => {
    localStorage.setItem(INSTALL_ID_KEY, "C:\\Users\\someone");
    expect(installId().isNew).toBe(true);
  });

  it("accepts only the lowercase UUID shape Rust accepts", () => {
    expect(isInstallId(ID)).toBe(true);
    expect(isInstallId(ID.toUpperCase())).toBe(false);
    expect(isInstallId(ID.replace(/-/g, ""))).toBe(false);
    expect(isInstallId(`${ID}0`)).toBe(false);
  });
});
