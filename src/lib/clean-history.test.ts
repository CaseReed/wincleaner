import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CleanReport } from "@/lib/api";
import {
  CLEAN_HISTORY_KEY,
  MAX_HISTORY_ENTRIES,
  clearCleanHistory,
  exportCleanHistory,
  readCleanHistory,
  recordCleanHistory,
} from "./clean-history";

const START = new Date("2026-10-01T10:00:00.000Z");
const END = new Date("2026-10-01T10:00:02.500Z");
const REPORT: CleanReport = {
  deleted: 4,
  freed_bytes: 1024,
  recycled_bytes: 4096,
  skipped: [{ path: String.raw`C:\Users\Alice\private.txt`, reason: "Alice's private error" }],
};

beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe("cleanup history", () => {
  it("records only aggregate results, keeps the cleanup mode and measures its duration", () => {
    expect(recordCleanHistory(REPORT, "auto", START, END)).toBe(true);
    expect(readCleanHistory()).toEqual([{
      completedAt: END.toISOString(), durationMs: 2500, mode: "auto", status: "completed",
      filesProcessed: 4, bytesPermanentlyRemoved: 1024, bytesRecycled: 4096, filesSkipped: 1,
    }]);
    const stored = localStorage.getItem(CLEAN_HISTORY_KEY)!;
    expect(stored).not.toMatch(/Alice|private|path|reason|skipped.*\[/i);
    const exported = JSON.parse(exportCleanHistory(readCleanHistory()));
    expect(exported.schema_version).toBe(1);
    expect(exported.entries[0]).toMatchObject({ bytes_permanently_removed: 1024, bytes_recycled: 4096 });
    expect(exported.note).toContain("not measured free disk space");
    expect(JSON.stringify(exported)).not.toMatch(/Alice|private|path|reason/i);
  });

  it("retains the 20 most recent returned reports including a cancelled partial result", () => {
    for (let i = 0; i <= MAX_HISTORY_ENTRIES; i++) {
      recordCleanHistory({ ...REPORT, deleted: i }, "trash", START, new Date(END.getTime() + i));
    }
    expect(readCleanHistory()).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(readCleanHistory()[0].filesProcessed).toBe(MAX_HISTORY_ENTRIES);
    expect(readCleanHistory()[MAX_HISTORY_ENTRIES - 1].filesProcessed).toBe(1);
    recordCleanHistory(REPORT, "permanent", START, END, false, "cancelled");
    expect(readCleanHistory()[0]).toMatchObject({ status: "cancelled", filesProcessed: 4 });
  });

  it("isolates sandbox reads, writes and clearing", () => {
    recordCleanHistory(REPORT, "auto", START, END);
    expect(readCleanHistory(true)).toEqual([]);
    recordCleanHistory({ ...REPORT, deleted: 90 }, "permanent", START, END, true);
    expect(readCleanHistory(true)[0].filesProcessed).toBe(90);
    expect(readCleanHistory()[0].filesProcessed).toBe(4);
    clearCleanHistory(true);
    expect(readCleanHistory(true)).toEqual([]);
    expect(readCleanHistory()).toHaveLength(1);
  });

  it("drops unknown stored fields before display and export, even if they contain private data", () => {
    recordCleanHistory(REPORT, "auto", START, END);
    const unsafe = { ...readCleanHistory()[0], username: "Alice", paths: ["private"] };
    localStorage.setItem(CLEAN_HISTORY_KEY, JSON.stringify({ version: 1, entries: [unsafe] }));
    expect(readCleanHistory()[0]).not.toHaveProperty("username");
    expect(exportCleanHistory([unsafe])).not.toMatch(/Alice|private|username|paths/);
  });

  it("refuses invalid dates, negative or unsafe counts and future schemas", () => {
    expect(recordCleanHistory(REPORT, "auto", new Date("invalid"), END)).toBe(false);
    expect(recordCleanHistory({ ...REPORT, deleted: -1 }, "auto", START, END)).toBe(false);
    expect(recordCleanHistory({ ...REPORT, freed_bytes: Number.MAX_SAFE_INTEGER + 1 }, "auto", START, END)).toBe(false);
    recordCleanHistory(REPORT, "auto", START, END);
    const valid = readCleanHistory()[0];
    localStorage.setItem(CLEAN_HISTORY_KEY, JSON.stringify({ version: 1, entries: [
      { ...valid, completedAt: "2026-02-31T10:00:00.000Z" },
      { ...valid, status: "private-message" },
      { ...valid, durationMs: -2 },
      valid,
    ] }));
    expect(readCleanHistory()).toEqual([valid]);
    localStorage.setItem(CLEAN_HISTORY_KEY, JSON.stringify({ version: 2, entries: [valid] }));
    expect(readCleanHistory()).toEqual([]);
    localStorage.setItem(CLEAN_HISTORY_KEY, "x".repeat(32_769));
    expect(readCleanHistory()).toEqual([]);
  });

  it("handles storage exceptions and malformed data without hiding a cleanup report", () => {
    localStorage.setItem(CLEAN_HISTORY_KEY, "not json");
    expect(readCleanHistory()).toEqual([]);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    expect(recordCleanHistory(REPORT, "auto", START, END)).toBe(false);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("denied"); });
    expect(clearCleanHistory()).toBe(false);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    expect(readCleanHistory()).toEqual([]);
  });

  it("keeps earlier results when a read fails before appending the next one", () => {
    recordCleanHistory(REPORT, "auto", START, END);
    const write = vi.spyOn(Storage.prototype, "setItem");
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    expect(recordCleanHistory({ ...REPORT, deleted: 99 }, "auto", START, END)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    read.mockRestore();
    expect(readCleanHistory()).toHaveLength(1);
    expect(readCleanHistory()[0].filesProcessed).toBe(4);
  });
});
