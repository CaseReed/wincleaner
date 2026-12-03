import type { CleanMode, CleanReport } from "@/lib/api";

export const CLEAN_HISTORY_KEY = "wincleaner.cleanHistory.v1";
export const MAX_HISTORY_ENTRIES = 20;
const MAX_STORAGE_LENGTH = 32_768;

export interface CleanHistoryEntry {
  completedAt: string;
  durationMs: number;
  mode: CleanMode;
  status: "completed" | "cancelled";
  filesProcessed: number;
  bytesPermanentlyRemoved: number;
  bytesRecycled: number;
  filesSkipped: number;
}

function key(sandbox: boolean): string {
  return sandbox ? `${CLEAN_HISTORY_KEY}.sandbox` : CLEAN_HISTORY_KEY;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Project onto a fixed schema: paths, rule names and raw errors never survive. */
function parseEntry(value: unknown): CleanHistoryEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.completedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.completedAt)) return null;
  const date = new Date(row.completedAt);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== row.completedAt) return null;
  if (row.mode !== "auto" && row.mode !== "trash" && row.mode !== "permanent") return null;
  if (row.status !== "completed" && row.status !== "cancelled") return null;
  if (!count(row.durationMs) || !count(row.filesProcessed) || !count(row.bytesPermanentlyRemoved)
    || !count(row.bytesRecycled) || !count(row.filesSkipped)) return null;
  return {
    completedAt: row.completedAt,
    durationMs: row.durationMs,
    mode: row.mode,
    status: row.status,
    filesProcessed: row.filesProcessed,
    bytesPermanentlyRemoved: row.bytesPermanentlyRemoved,
    bytesRecycled: row.bytesRecycled,
    filesSkipped: row.filesSkipped,
  };
}

function decodeHistory(raw: string | null): CleanHistoryEntry[] {
  try {
    if (!raw || raw.length > MAX_STORAGE_LENGTH) return [];
    const data: unknown = JSON.parse(raw);
    if (typeof data !== "object" || data === null) return [];
    const { version, entries } = data as Record<string, unknown>;
    if (version !== 1 || !Array.isArray(entries)) return [];
    return entries.slice(0, MAX_HISTORY_ENTRIES).flatMap((row: unknown) => {
      const entry = parseEntry(row);
      return entry ? [entry] : [];
    });
  } catch {
    return [];
  }
}

export function readCleanHistory(sandbox = false): CleanHistoryEntry[] {
  try {
    return decodeHistory(localStorage.getItem(key(sandbox)));
  } catch {
    return [];
  }
}

/** Called once when a clean returns, never from a render effect. */
export function recordCleanHistory(
  report: CleanReport,
  mode: CleanMode,
  startedAt: Date,
  completedAt: Date,
  sandbox = false,
  status: CleanHistoryEntry["status"] = "completed",
): boolean {
  try {
    const entry = parseEntry({
      completedAt: completedAt.toISOString(),
      durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
      mode,
      status,
      filesProcessed: report.deleted,
      bytesPermanentlyRemoved: report.freed_bytes,
      bytesRecycled: report.recycled_bytes ?? 0,
      filesSkipped: report.skipped.length,
    });
    if (!entry) return false;
    // A failed read must not replace an existing history with a single entry.
    const entries = [entry, ...decodeHistory(localStorage.getItem(key(sandbox)))].slice(0, MAX_HISTORY_ENTRIES);
    localStorage.setItem(key(sandbox), JSON.stringify({ version: 1, entries }));
    return true;
  } catch {
    return false;
  }
}

export function clearCleanHistory(sandbox = false): boolean {
  try {
    localStorage.removeItem(key(sandbox));
    return true;
  } catch {
    return false;
  }
}

/** Keep this allowlist even when exporting records already read from storage. */
export function exportCleanHistory(entries: CleanHistoryEntry[]): string {
  return JSON.stringify({
    schema_version: 1,
    note: "Aggregate cleanup results only. Byte counts are logical file sizes, not measured free disk space.",
    entries: entries.slice(0, MAX_HISTORY_ENTRIES).flatMap((row) => {
      const entry = parseEntry(row);
      if (!entry) return [];
      return [{
        completed_at: entry.completedAt,
        duration_ms: entry.durationMs,
        mode: entry.mode,
        status: entry.status,
        files_processed: entry.filesProcessed,
        bytes_permanently_removed: entry.bytesPermanentlyRemoved,
        bytes_recycled: entry.bytesRecycled,
        files_skipped: entry.filesSkipped,
      }];
    }),
  }, null, 2);
}
