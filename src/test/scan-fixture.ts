import type { PathPage, ScanResult, SelectionTotals } from "@/lib/api";

/** In-memory IPC fixture: Analyze carries summaries; paths require a page request. */
export function createScanFixture() {
  let generation = 0;
  let measured: ScanResult[] = [];
  return {
    reset() { generation = 0; measured = []; },
    capture(results: ScanResult[]): ScanResult[] {
      generation += 1;
      measured = results;
      return results.map((result) => ({
        ...result, scan_id: generation, path_count: result.paths.length, paths: [],
      }));
    },
    selection(scanId: number, ids: string[]): Promise<SelectionTotals> {
      if (scanId !== generation) return Promise.reject("stale-analysis");
      const chosen = measured.filter((r) => ids.includes(r.rule_id));
      return Promise.resolve({
        file_count: chosen.reduce((sum, r) => sum + r.file_count, 0),
        total_bytes: chosen.reduce((sum, r) => sum + r.total_bytes, 0),
        by_rule: Object.fromEntries(chosen.map((r) => [r.rule_id, r.total_bytes])),
      });
    },
    page(scanId: number, ruleId: string, offset: number): Promise<PathPage> {
      const result = measured.find((r) => r.rule_id === ruleId);
      if (scanId !== generation || !result) return Promise.reject("stale-analysis");
      return Promise.resolve({
        total: result.paths.length, offset,
        rows: result.paths.slice(offset, offset + 100).map((path, index) => ({
          index: offset + index, path, bytes: 0,
        })),
      });
    },
  };
}
