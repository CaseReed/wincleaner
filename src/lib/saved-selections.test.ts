import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SAVED_SELECTIONS,
  SAVED_SELECTIONS_KEY,
  readSavedSelections,
  reconcileSelection,
  removeSavedSelection,
  saveSelection,
} from "./saved-selections";

beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe("saved selections", () => {
  it("reconciles removed and unavailable rules without opting into new rules", () => {
    expect(saveSelection("My weekly clean", ["windows.temp", "winapp2.old-app", "missing", "windows.temp"]).ok).toBe(true);
    const [saved] = readSavedSelections();
    const loaded = reconcileSelection(saved, [
      { id: "windows.temp", unavailable_reason: null },
      { id: "winapp2.old-app", unavailable_reason: "not installed" },
      { id: "brand-new-rule", unavailable_reason: null },
      { id: "recycle-bin", unavailable_reason: null },
    ]);
    expect([...loaded.selected]).toEqual(["windows.temp"]);
    expect(loaded.removed).toBe(1);
    expect(loaded.unavailable).toBe(1);
  });

  it("retains an intentionally empty selection and replaces a matching name", () => {
    saveSelection("  My   clean ", ["windows.temp"]);
    saveSelection("MY CLEAN", []);
    expect(readSavedSelections()).toEqual([{ name: "MY CLEAN", ruleIds: [] }]);
    expect(reconcileSelection(readSavedSelections()[0], [{ id: "windows.temp", unavailable_reason: null }]).selected.size).toBe(0);
  });

  it("bounds named selections without evicting existing ones and permits an update at the limit", () => {
    for (let i = 0; i < MAX_SAVED_SELECTIONS; i++) expect(saveSelection(`Selection ${i}`, ["windows.temp"]).ok).toBe(true);
    expect(saveSelection("One too many", [])).toEqual({ ok: false, error: "limit" });
    expect(readSavedSelections()).toHaveLength(MAX_SAVED_SELECTIONS);
    expect(saveSelection("Selection 0", []).ok).toBe(true);
    expect(readSavedSelections()[0].ruleIds).toEqual([]);
  });

  it("never loads or modifies the real selections from the sandbox", () => {
    saveSelection("Real", ["windows.temp"]);
    expect(readSavedSelections(true)).toEqual([]);
    saveSelection("Sandbox", ["chrome.cache"], true);
    expect(readSavedSelections().map((row) => row.name)).toEqual(["Real"]);
    expect(readSavedSelections(true).map((row) => row.name)).toEqual(["Sandbox"]);
    expect(removeSavedSelection("Sandbox", true)).toBe(true);
    expect(readSavedSelections(true)).toEqual([]);
    expect(readSavedSelections()).toHaveLength(1);
  });

  it("rejects excessive names, paths masquerading as ids and oversized rule lists", () => {
    expect(saveSelection(" ", []).ok).toBe(false);
    expect(saveSelection("x".repeat(61), []).ok).toBe(false);
    expect(saveSelection("Path", [String.raw`C:\Users\Alice\secret`]).ok).toBe(false);
    expect(saveSelection("Huge", Array.from({ length: 5_001 }, (_, i) => `rule-${i}`)).ok).toBe(false);
    expect(readSavedSelections()).toEqual([]);
  });

  it("validates stored rows, removes duplicates, and ignores corrupt or unknown schemas", () => {
    localStorage.setItem(SAVED_SELECTIONS_KEY, JSON.stringify({ version: 1, selections: [
      { name: "valid", ruleIds: ["windows.temp", "windows.temp"], path: "private" },
      { name: "VALID", ruleIds: ["recycle-bin"] },
      { name: "wrong", ruleIds: [12] },
      null,
    ] }));
    expect(readSavedSelections()).toEqual([{ name: "valid", ruleIds: ["windows.temp"] }]);
    localStorage.setItem(SAVED_SELECTIONS_KEY, "{broken");
    expect(readSavedSelections()).toEqual([]);
    localStorage.setItem(SAVED_SELECTIONS_KEY, JSON.stringify({ version: 2, selections: [{ name: "unknown", ruleIds: [] }] }));
    expect(readSavedSelections()).toEqual([]);
    localStorage.setItem(SAVED_SELECTIONS_KEY, "x".repeat(4_000_001));
    expect(readSavedSelections()).toEqual([]);
  });

  it("reports persistence refusal and never claims a selection was saved", () => {
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    expect(saveSelection("Weekly", ["windows.temp"])).toEqual({ ok: false, error: "storage" });
    expect(removeSavedSelection("Weekly")).toBe(false);
    set.mockRestore();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    expect(readSavedSelections()).toEqual([]);
  });

  it("does not overwrite existing choices when reading storage is temporarily refused", () => {
    saveSelection("Keep me", ["windows.temp"]);
    const write = vi.spyOn(Storage.prototype, "setItem");
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    expect(saveSelection("New", [])).toEqual({ ok: false, error: "storage" });
    expect(removeSavedSelection("Keep me")).toBe(false);
    expect(write).not.toHaveBeenCalled();
    read.mockRestore();
    expect(readSavedSelections()[0].name).toBe("Keep me");
  });
});
