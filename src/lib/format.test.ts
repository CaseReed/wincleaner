import { describe, it, expect } from "vitest";
import { formatBytes, formatCount } from "./format";

describe("formatBytes", () => {
  it("shows zero bytes", () => {
    expect(formatBytes(0)).toBe("0 B");
  });

  it("shows raw bytes below 1 KB", () => {
    expect(formatBytes(512)).toBe("512 B");
  });

  it("shows kilobytes with one decimal", () => {
    expect(formatBytes(1536)).toBe("1.5 KB");
  });

  it("shows megabytes", () => {
    expect(formatBytes(5 * 1024 * 1024)).toBe("5 MB");
  });

  it("shows gigabytes", () => {
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe("3 GB");
  });

  it("never shows 1024 of a unit when the value rounds up to it", () => {
    expect(formatBytes(1024 * 1024 - 1)).toBe("1 MB");
    expect(formatBytes(1024 * 1024 * 1024 - 1, "fr-FR")).toBe("1 Go");
    // Just below the rounding point, the smaller unit stays.
    expect(formatBytes(1024 * 1024 - 60)).toBe("1023.9 KB");
  });
});

describe("formatCount", () => {
  it("groups thousands with a comma", () => {
    expect(formatCount(1234567)).toBe("1,234,567");
  });
});
