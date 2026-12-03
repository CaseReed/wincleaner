import { describe, it, expect, vi, beforeEach } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

import {
  scan,
  clean,
  cancelOperation,
  scanPaths,
  scanSelection,
  addExclusion,
  listRules,
  listStartup,
  setStartupEnabled,
  runningBrowsers,
  groupByCategory,
  filterRules,
  sortGrouped,
  remainingAfterExclusions,
  sumRemaining,
  type RuleSummary,
  type ScanResult,
} from "./api";

describe("api", () => {
  beforeEach(() => { invoke.mockReset(); });

  it("scan sends ruleIds in camelCase", async () => {
    invoke.mockResolvedValue([]);
    await scan(["windows.temp"], "scan-run");
    expect(invoke).toHaveBeenCalledWith("scan", { ruleIds: ["windows.temp"], operationId: "scan-run" });
  });

  it("clean sends ruleIds, mode and the reviewed generation", async () => {
    invoke.mockResolvedValue({ freed_bytes: 0, deleted: 0, skipped: [] });
    await clean(["edge.cache"], "auto", 42, "clean-run");
    expect(invoke).toHaveBeenCalledWith("clean", {
      ruleIds: ["edge.cache"],
      mode: "auto",
      scanId: 42,
      operationId: "clean-run",
    });
  });

  it("cancels only the named operation", async () => {
    invoke.mockResolvedValue(true);
    expect(await cancelOperation("scan-run")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("cancel_operation", { operationId: "scan-run" });
  });

  it("requests totals and path pages from the reviewed generation", async () => {
    invoke.mockResolvedValue({});
    await scanSelection(42, ["edge.cache"]);
    expect(invoke).toHaveBeenLastCalledWith("scan_selection", { scanId: 42, ruleIds: ["edge.cache"] });
    await scanPaths(42, "edge.cache", 100);
    expect(invoke).toHaveBeenLastCalledWith("scan_paths", { scanId: 42, ruleId: "edge.cache", offset: 100 });
  });

  it.each([false, true])("adds scoped protection using an index and generation (global: %s)", async (global) => {
    invoke.mockResolvedValue({});
    await addExclusion("edge.cache", 105, "folder", 42, global);
    expect(invoke).toHaveBeenLastCalledWith("add_exclusion", {
      ruleId: "edge.cache", index: 105, scope: "folder", scanId: 42, global,
    });
  });

  it("listRules, listStartup and runningBrowsers take no argument", async () => {
    invoke.mockResolvedValue([]);
    await listRules();
    expect(invoke).toHaveBeenCalledWith("list_rules");
    await listStartup();
    expect(invoke).toHaveBeenCalledWith("list_startup");
    await runningBrowsers();
    expect(invoke).toHaveBeenCalledWith("running_browsers");
  });

  it("setStartupEnabled sends id and enabled", async () => {
    invoke.mockResolvedValue(undefined);
    await setStartupEnabled("run:OneDrive", false);
    expect(invoke).toHaveBeenCalledWith("set_startup_enabled", {
      id: "run:OneDrive",
      enabled: false,
    });
  });

  it("groupByCategory preserves the order the categories appear in", () => {
    const rules: RuleSummary[] = [
      { id: "a", category: "System", label: "A", risk: "low", kind: "files", default_checked: true, note: null, label_fr: null, description_fr: null, category_fr: null, unavailable_reason: null },
      { id: "b", category: "Browsers", label: "B", risk: "low", kind: "files", default_checked: true, note: null, label_fr: null, description_fr: null, category_fr: null, unavailable_reason: null },
      { id: "c", category: "System", label: "C", risk: "medium", kind: "files", default_checked: false, note: null, label_fr: null, description_fr: null, category_fr: null, unavailable_reason: null },
    ];
    const grouped = groupByCategory(rules);
    expect(grouped.map(([cat]) => cat)).toEqual(["System", "Browsers"]);
    expect(grouped[0][1].map((r) => r.id)).toEqual(["a", "c"]);
  });

  describe("filterRules", () => {
    const rules = [
      {
        id: "windows.temp",
        category: "System",
        label: "Temporary files",
        label_fr: "Fichiers temporaires",
        risk: "low",
        kind: "files",
        default_checked: true,
        note: null,
        unavailable_reason: null,
      },
      { id: "winapp2.7-zip", category: "Applications", label: "7-Zip", risk: "medium", kind: "files", default_checked: false, note: null, unavailable_reason: null },
    ] as RuleSummary[];

    it("returns everything for an empty query", () => {
      expect(filterRules(rules, "   ")).toHaveLength(2);
    });

    it("matches the label, case-insensitively, across categories", () => {
      expect(filterRules(rules, "zip").map((r) => r.id)).toEqual(["winapp2.7-zip"]);
      expect(filterRules(rules, "TEMPORARY").map((r) => r.id)).toEqual(["windows.temp"]);
      expect(filterRules(rules, "nothing")).toEqual([]);
    });

    /// A rule's French label matches too, regardless of the UI's current
    /// language: a Winapp2 rule has none and is unaffected.
    it("also matches a rule's French label", () => {
      expect(filterRules(rules, "temporaires").map((r) => r.id)).toEqual(["windows.temp"]);
    });
  });

  describe("sortGrouped", () => {
    const grouped: [string, RuleSummary[]][] = [
      ["System", [{ id: "a" }, { id: "b" }] as RuleSummary[]],
      ["Applications", [{ id: "c" }] as RuleSummary[]],
    ];
    const results = [
      { rule_id: "a", file_count: 1, total_bytes: 10, paths: [], skipped: 0 },
      { rule_id: "b", file_count: 1, total_bytes: 300, paths: [], skipped: 0 },
      { rule_id: "c", file_count: 1, total_bytes: 500, paths: [], skipped: 0 },
    ];

    it("returns the input untouched when there is no scan yet", () => {
      expect(sortGrouped(grouped, null)).toEqual(grouped);
    });

    it("sorts rules inside a category and categories by their total, descending", () => {
      // Applications totals 500 (just "c"), System totals 310 (300 + 10):
      // Applications comes first, and within System "b" outranks "a".
      const sorted = sortGrouped(grouped, results);
      expect(sorted.map(([category]) => category)).toEqual(["Applications", "System"]);
      expect(sorted[1][1].map((r) => r.id)).toEqual(["b", "a"]);
    });

    it("treats a rule with no result as zero bytes", () => {
      const sorted = sortGrouped(grouped, [results[0]]);
      expect(sorted.map(([category]) => category)).toEqual(["System", "Applications"]);
      expect(sorted[0][1].map((r) => r.id)).toEqual(["a", "b"]);
    });
  });

  describe("remainingAfterExclusions", () => {
    const TEMP: ScanResult = {
      rule_id: "windows.temp",
      file_count: 3,
      total_bytes: 3072,
      paths: ["a", "b", "c"],
      skipped: 0,
    };

    it("is the measured figure, exact, when nothing is hidden", () => {
      expect(remainingAfterExclusions(TEMP, undefined)).toEqual({
        bytes: 3072,
        files: 3,
        exact: true,
      });
      expect(remainingAfterExclusions(TEMP, new Set())).toEqual({
        bytes: 3072,
        files: 3,
        exact: true,
      });
    });

    /// No per-file size: the bytes stay as an upper bound, never an estimate
    /// that could understate what an irreversible clean deletes.
    it("drops the files exactly and keeps the bytes as an upper bound", () => {
      expect(remainingAfterExclusions(TEMP, new Set([1]))).toEqual({
        bytes: 3072,
        files: 2,
        exact: false,
      });
    });

    it("is exactly empty once every listed file is hidden", () => {
      expect(remainingAfterExclusions(TEMP, new Set([0, 1, 2]))).toEqual({
        bytes: 0,
        files: 0,
        exact: true,
      });
    });

    /// Were the path list ever capped, hiding every row on screen would not
    /// mean the rule is empty: the figure stays an upper bound.
    it("does not call a capped list empty", () => {
      const capped = { ...TEMP, file_count: 10, total_bytes: 10240 };
      expect(remainingAfterExclusions(capped, new Set([0, 1, 2]))).toEqual({
        bytes: 10240,
        files: 7,
        exact: false,
      });
    });

    it("sums several rules, exact only if all of them are", () => {
      const edge: ScanResult = {
        rule_id: "edge.cache",
        file_count: 1,
        total_bytes: 1024,
        paths: ["d"],
        skipped: 0,
      };
      expect(sumRemaining([TEMP, edge], new Map())).toEqual({ bytes: 4096, exact: true });
      expect(
        sumRemaining([TEMP, edge], new Map([["edge.cache", new Set([0])]])),
      ).toEqual({ bytes: 3072, exact: true });
      expect(
        sumRemaining([TEMP, edge], new Map([["windows.temp", new Set([0])]])),
      ).toEqual({ bytes: 4096, exact: false });
    });
  });
});
