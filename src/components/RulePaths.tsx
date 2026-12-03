import { useEffect, useRef, useState } from "react";
import { FileX, FolderX } from "lucide-react";
import { scanPaths, type ExclusionScope, type PathPage, type ScanResult } from "@/lib/api";
import { useI18n } from "@/i18n";
import { Button } from "./ui/button";

export function RulePaths({ result, label, disabled, onExclude }: {
  result: ScanResult;
  label: string;
  disabled: boolean;
  onExclude: (ruleId: string, index: number, scope: ExclusionScope, global: boolean) => void;
}) {
  const { t, formatCount } = useI18n();
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<PathPage | null>(null);
  const [error, setError] = useState(false);
  const [global, setGlobal] = useState(false);
  /// The Exclude button pressed last. It is disabled while the call runs,
  /// which drops the focus; a refused exclusion leaves its row in place, and
  /// the focus goes back to it. An accepted one unmounts this list, and the
  /// Cleanup panel moves the focus to the rule instead.
  const pressed = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (disabled || !pressed.current) return;
    const button = pressed.current;
    pressed.current = null;
    if (button.isConnected) button.focus();
  }, [disabled]);
  useEffect(() => {
    let current = true;
    setPage(null);
    setError(false);
    scanPaths(result.scan_id, result.rule_id, offset)
      .then((next) => { if (current) setPage(next); })
      .catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [result, offset]);
  return <div className="mx-4 mb-3 ml-11 space-y-2">
    <label className="flex items-center gap-2 text-xs">
      <input type="checkbox" className="rounded focus-visible:ring-3 focus-visible:ring-ring" checked={global} disabled={disabled} onChange={(e) => setGlobal(e.target.checked)} />
      {t("exclusions.globalChoice")}
    </label>
    {error ? <p role="alert">{t("analysis.stale")}</p> : !page ? <p role="status">{t("paths.loading")}</p> : <>
      <ul className="max-h-48 overflow-auto rounded-md bg-muted p-3 font-mono text-xs text-muted-foreground">
        {page.rows.map(({ index, path }) => <li key={index} className="group flex items-center gap-2 py-0.5">
          <span className="min-w-0 flex-1 truncate" title={path}>{path}</span>
          {(["file", "folder"] as const).map((scope) => <button key={scope} type="button"
            disabled={disabled} data-testid={`exclude-${scope}-${result.rule_id}-${index}`}
            aria-label={t(scope === "file" ? "rules.excludeFileOf" : "rules.excludeFolderOf", { path, label })}
            onClick={(event) => {
              pressed.current = event.currentTarget;
              onExclude(result.rule_id, index, scope, global);
            }}
            className="shrink-0 rounded p-1 hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring">
            {scope === "file" ? <FileX aria-hidden="true" className="size-3.5" /> : <FolderX aria-hidden="true" className="size-3.5" />}
          </button>)}
        </li>)}
      </ul>
      <div className="flex items-center gap-3 text-xs">
        <Button size="sm" variant="outline" disabled={disabled || offset === 0} onClick={() => setOffset(Math.max(0, offset - 100))}>{t("paths.previous")}</Button>
        <span role="status">{t("paths.page", { first: formatCount(Math.min(offset + 1, page.total)), last: formatCount(offset + page.rows.length), total: formatCount(page.total) })}</span>
        <Button size="sm" variant="outline" disabled={disabled || offset + page.rows.length >= page.total} onClick={() => setOffset(offset + 100)}>{t("paths.next")}</Button>
      </div>
    </>}
  </div>;
}
