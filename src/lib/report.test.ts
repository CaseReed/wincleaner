import { describe, it, expect, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { I18nProvider, LANGUAGE_KEY, useI18n, type I18n } from "@/i18n";
import type { CleanReport, RuleSummary, ScanResult } from "@/lib/api";
import { buildReportData, buildReportJson, buildReportText } from "./report";

function i18n(): I18n {
  return renderHook(() => useI18n()).result.current;
}

/// `useI18n()` outside a provider is English (see `src/i18n/index.tsx`); a
/// French report is read the same way the components read one, through
/// `I18nProvider` with the language stored under `LANGUAGE_KEY`.
function frenchI18n(): I18n {
  window.localStorage.setItem(LANGUAGE_KEY, "fr");
  return renderHook(() => useI18n(), { wrapper: I18nProvider }).result.current;
}

const RULES: RuleSummary[] = [
  {
    id: "windows.temp",
    category: "System",
    label: "Temporary files",
    risk: "low",
    kind: "files",
    default_checked: true,
    note: null,
    unavailable_reason: null,
    label_fr: "Fichiers temporaires",
    description_fr: null,
    category_fr: null,
  },
  {
    id: "windows.recycle-bin",
    category: "System",
    label: "Recycle Bin",
    risk: "medium",
    kind: "recycle-bin",
    default_checked: false,
    note: null,
    unavailable_reason: null,
    label_fr: null,
    description_fr: null,
    category_fr: null,
  },
];

const SCANNED: ScanResult[] = [
  { rule_id: "windows.temp", file_count: 12, total_bytes: 1_288_490_188, paths: [], skipped: 0 },
  { rule_id: "windows.recycle-bin", file_count: 40, total_bytes: 134_217_728, paths: [], skipped: 2 },
];

const CLEAN_REPORT: CleanReport = {
  freed_bytes: 1_422_707_916,
  deleted: 52,
  skipped: [
    {
      path: String.raw`C:\Users\T\AppData\Local\Temp\lock.tmp`,
      reason: "file in use",
      code: "in-use",
    },
  ],
};

const GENERATED_AT = new Date("2026-09-12T14:32:00.000Z");

describe("buildReportData", () => {
  it("marks an interrupted cleanup as partial in both export formats", () => {
    const data = buildReportData(RULES, SCANNED,
      { freed_bytes: 10, recycled_bytes: 20, deleted: 3, skipped: [], cancelled: true },
      "auto", "0.10.2", GENERATED_AT);
    expect(buildReportJson(data).status).toBe("cancelled");
    expect(buildReportText(data, i18n())).toContain("Cleanup cancelled");
    expect(buildReportJson(data).totals.files_processed).toBe(3);
  });
  it("keeps permanent deletion and recycling distinct in mixed-mode reports", () => {
    const data = buildReportData(RULES, SCANNED,
      { freed_bytes: 1024, recycled_bytes: 4096, deleted: 3, skipped: [] },
      "auto", "0.10.2", GENERATED_AT);
    expect(buildReportJson(data).totals).toEqual({
      files_processed: 3, bytes_permanently_removed: 1024, bytes_recycled: 4096,
    });
    const text = buildReportText(data, i18n());
    expect(text).toContain("1 KB permanently removed");
    expect(text).toContain("4 KB sent to the Recycle Bin (still on disk)");
    expect(text).not.toContain("5 KB");
  });
  it("pairs scanned rules with their labels and carries the clean totals", () => {
    const data = buildReportData(RULES, SCANNED, CLEAN_REPORT, "trash", "0.7.0", GENERATED_AT);
    expect(data.rules).toEqual([
      {
        id: "windows.temp",
        label: "Temporary files",
        label_fr: "Fichiers temporaires",
        files: 12,
        bytes: 1_288_490_188,
        skipped: 0,
      },
      {
        id: "windows.recycle-bin",
        label: "Recycle Bin",
        label_fr: null,
        files: 40,
        bytes: 134_217_728,
        skipped: 2,
      },
    ]);
    expect(data.totalFiles).toBe(52);
    expect(data.totalBytes).toBe(1_422_707_916);
    expect(data.skipped).toEqual(CLEAN_REPORT.skipped);
    expect(data.mode).toBe("trash");
    expect(data.version).toBe("0.7.0");
  });

  it("falls back to the rule id when the rule is no longer in the catalogue", () => {
    const data = buildReportData([], SCANNED, CLEAN_REPORT, "auto", "0.7.0", GENERATED_AT);
    expect(data.rules[0].label).toBe("windows.temp");
  });
});

describe("buildReportText", () => {
  afterEach(() => {
    window.localStorage.removeItem(LANGUAGE_KEY);
  });

  it("uses the rule's French label when the interface is French", () => {
    const data = buildReportData(RULES, SCANNED, CLEAN_REPORT, "trash", "0.7.0", GENERATED_AT);
    const text = buildReportText(data, frenchI18n());
    expect(text).toContain("Fichiers temporaires — 12 fichiers mesurés, 1,2 Go");
    // A rule with no `label_fr` (community rule, or none set) still falls
    // back to its English label rather than going blank.
    expect(text).toContain("Recycle Bin — 40 fichiers mesurés, 128 Mo (2 ignorés)");
  });

  it("agrees each count with its noun, in French too", () => {
    const one: ScanResult[] = [
      { rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 1 },
    ];
    const data = buildReportData(RULES, one, { ...CLEAN_REPORT, deleted: 1 }, "trash", "0.7.0", GENERATED_AT);
    const english = buildReportText(data, i18n());
    expect(english).toContain("Temporary files — 1 file measured, 1 KB (1 skipped)");
    expect(english).toContain("Total: 1 file processed,");
    const french = buildReportText(data, frenchI18n());
    expect(french).toContain("Fichiers temporaires — 1 fichier mesuré, 1 Ko (1 ignoré)");
    expect(french).toContain("Total : 1 fichier traité,");
  });

  it("renders a readable report with a total and the skipped paths", () => {
    const data = buildReportData(RULES, SCANNED, CLEAN_REPORT, "trash", "0.7.0", GENERATED_AT);
    const text = buildReportText(data, i18n());
    expect(text).toContain("WinCleaner 0.7.0");
    expect(text).toContain("Mode: Recycle Bin");
    expect(text).toContain("Per rule: measured by the last Analyze. Totals: logical sizes removed, not measured free disk space.");
    expect(text).toContain("Temporary files — 12 files measured, 1.2 GB");
    expect(text).toContain("Recycle Bin — 40 files measured, 128 MB (2 skipped)");
    expect(text).toContain("Total: 52 files processed, 1.3 GB permanently removed");
    expect(text).toContain("Skipped:");
    // The translated reason, not the raw message: the report is read by a
    // person, and the raw one stays in the JSON and in the row's tooltip.
    expect(text).toContain(
      String.raw`C:\Users\T\AppData\Local\Temp\lock.tmp — File in use or locked`,
    );
  });

  it("omits the skipped section when nothing was skipped", () => {
    const data = buildReportData(
      RULES,
      SCANNED,
      { ...CLEAN_REPORT, skipped: [] },
      "auto",
      "0.7.0",
      GENERATED_AT,
    );
    expect(buildReportText(data, i18n())).not.toContain("Skipped:");
  });
});

describe("buildReportJson", () => {
  it("is a stable, language-neutral, snake_case shape", () => {
    const data = buildReportData(RULES, SCANNED, CLEAN_REPORT, "permanent", "0.7.0", GENERATED_AT);
    expect(buildReportJson(data)).toEqual({
      schema_version: 2,
      status: "completed",
      version: "0.7.0",
      generated_at: "2026-09-12T14:32:00.000Z",
      mode: "permanent",
      note: expect.stringContaining("last Analyze"),
      rules: [
        {
          id: "windows.temp",
          label: "Temporary files",
          files_measured: 12,
          bytes_measured: 1_288_490_188,
          skipped: 0,
        },
        {
          id: "windows.recycle-bin",
          label: "Recycle Bin",
          files_measured: 40,
          bytes_measured: 134_217_728,
          skipped: 2,
        },
      ],
      totals: { files_processed: 52, bytes_permanently_removed: 1_422_707_916, bytes_recycled: 0 },
      skipped: [
        {
          path: String.raw`C:\Users\T\AppData\Local\Temp\lock.tmp`,
          reason: "file in use",
          code: "in-use",
        },
      ],
    });
  });

  it("keeps files_measured/bytes_measured distinct from totals when a rule skips files", () => {
    // The rule that skipped 2 files "measured" 40 at Analyze time; the
    // aggregate `totals` (from the real CleanReport) is what Clean actually
    // freed across every rule, and the two are not required to agree.
    const data = buildReportData(RULES, SCANNED, CLEAN_REPORT, "trash", "0.7.0", GENERATED_AT);
    const json = buildReportJson(data);
    expect(json.rules[1].files_measured).toBe(40);
    expect(json.totals.files_processed).toBe(52);
  });
});
