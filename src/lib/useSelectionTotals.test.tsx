import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScanResult, SelectionTotals } from "./api";

const { scanSelection } = vi.hoisted(() => ({ scanSelection: vi.fn() }));
vi.mock("./api", () => ({ scanSelection }));
import { useSelectionTotals } from "./useSelectionTotals";

const RESULTS: ScanResult[] = [
  { scan_id: 11, rule_id: "a", file_count: 1, total_bytes: 1024, paths: [], path_count: 1, skipped: 0 },
  { scan_id: 11, rule_id: "b", file_count: 1, total_bytes: 1024, paths: [], path_count: 1, skipped: 0 },
];
const totals = (bytes: number): SelectionTotals => ({ file_count: 1, total_bytes: bytes, by_rule: { a: bytes } });

describe("useSelectionTotals", () => {
  beforeEach(() => { scanSelection.mockReset(); });

  it("uses the backend union instead of adding overlapping rule summaries", async () => {
    scanSelection.mockResolvedValue(totals(1024));
    const selected = new Set(["a", "b"]);
    const { result } = renderHook(() => useSelectionTotals(RESULTS, selected));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.total).toBe(1024);
    expect(result.current.unchecked).toBe(0);
    expect(result.current.byRule).toEqual({ a: 1024 });
  });

  it("withdraws the previous total immediately when selection changes and ignores late replies", async () => {
    const pending: ((value: SelectionTotals) => void)[] = [];
    scanSelection.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const { result, rerender } = renderHook(({ selected }) => useSelectionTotals(RESULTS, selected), {
      initialProps: { selected: new Set(["a", "b"]) },
    });
    expect(result.current.ready).toBe(false);
    rerender({ selected: new Set(["a"]) });
    await act(async () => { pending[2](totals(256)); pending[3](totals(1024)); });
    expect(result.current).toMatchObject({ ready: true, total: 256, unchecked: 768 });
    await act(async () => { pending[0](totals(9999)); pending[1](totals(9999)); });
    expect(result.current).toMatchObject({ ready: true, total: 256, unchecked: 768 });

    rerender({ selected: new Set(["b"]) });
    expect(result.current).toMatchObject({ ready: false, total: 0 });
  });

  it("does not reuse totals from an older scan or enable cleaning when validation fails", async () => {
    scanSelection.mockResolvedValue(totals(1024));
    const selected = new Set(["a"]);
    const { result, rerender } = renderHook(({ results }) => useSelectionTotals(results, selected), {
      initialProps: { results: RESULTS },
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    scanSelection.mockRejectedValue("stale-analysis");
    rerender({ results: RESULTS.map((r) => ({ ...r, scan_id: 12 })) });
    expect(result.current.ready).toBe(false);
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.total).toBe(0);
  });
});
