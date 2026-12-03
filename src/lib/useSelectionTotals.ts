import { useEffect, useMemo, useState } from "react";
import { scanSelection, type ScanResult, type SelectionTotals } from "./api";

/** Only totals for this exact scan and selection can enable confirmation. */
export function useSelectionTotals(results: ScanResult[] | null, selected: Set<string>) {
  const ids = useMemo(() => (results ?? []).filter((r) => selected.has(r.rule_id)).map((r) => r.rule_id), [results, selected]);
  const [answer, setAnswer] = useState<{
    results: ScanResult[];
    ids: string[];
    selected: SelectionTotals;
    all: SelectionTotals;
  } | null>(null);
  const [failure, setFailure] = useState<ScanResult[] | null>(null);
  useEffect(() => {
    if (!results?.length) return;
    let current = true;
    const id = results[0].scan_id;
    Promise.all([scanSelection(id, ids), scanSelection(id, results.map((r) => r.rule_id))])
      .then(([selected, all]) => { if (current) setAnswer({ results, ids, selected, all }); })
      .catch(() => { if (current) setFailure(results); });
    return () => { current = false; };
  }, [results, ids]);
  const value = answer?.results === results && answer.ids === ids ? answer : null;
  return {
    ready: !!value || results?.length === 0,
    error: failure === results && results !== null && !value,
    total: value?.selected.total_bytes ?? 0,
    unchecked: value ? Math.max(0, value.all.total_bytes - value.selected.total_bytes) : 0,
    byRule: value?.selected.by_rule ?? {},
  };
}
