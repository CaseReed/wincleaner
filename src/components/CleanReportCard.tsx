import { useId } from "react";
import { ClipboardCopy } from "lucide-react";
import { useI18n } from "@/i18n";
import type { CleanReport } from "@/lib/api";
import { skipReasonKey } from "@/lib/report";
import { Button } from "./ui/button";

export function CleanReportCard({ report, onCopyReport, onCopyReportJson }: {
  report: CleanReport; onCopyReport: () => void; onCopyReportJson: () => void;
}) {
  const titleId = useId();
  const { t, txn, formatBytes, formatCount } = useI18n();
  return (
<section
            data-testid="clean-report"
            /// What the cleanup actually did, reported where the button was
            /// not: it is the answer to the click, so it is announced.
            role="status"
            aria-labelledby={titleId}
            className="rounded-lg border bg-card p-5"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 id={titleId} className="eyebrow text-muted-foreground">
                {t("report.title")}
              </h2>
              <div className="flex shrink-0 gap-2">
                <Button
                  data-testid="copy-report"
                  variant="outline"
                  size="sm"
                  onClick={onCopyReport}
                >
                  <ClipboardCopy className="size-3.5" aria-hidden="true" />
                  {t("report.copy")}
                </Button>
                <Button
                  data-testid="copy-report-json"
                  variant="outline"
                  size="sm"
                  onClick={onCopyReportJson}
                >
                  <ClipboardCopy className="size-3.5" aria-hidden="true" />
                  {t("report.copyJson")}
                </Button>
              </div>
            </div>
            <p className="mt-2 text-sm">
              {txn("report.summary", report.deleted, {
                bytes: (
                  <span className="font-mono tnum">{formatBytes(report.freed_bytes)}</span>
                ),
                count: (
                  <span className="font-mono tnum">{formatCount(report.deleted)}</span>
                ),
              })}
            </p>
            {report.cancelled && <p className="mt-2 text-sm font-medium">{t("operation.cancelledClean")}</p>}
            <p data-testid="recycled-bytes" className="mt-1 text-sm text-muted-foreground">
              {t("report.recycled", { bytes: formatBytes(report.recycled_bytes ?? 0) })}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">{t("report.logicalSizes")}</p>
            {report.skipped.length > 0 && (
              <>
                <h3 className="mt-4 text-xs font-medium text-muted-foreground">
                  {txn("report.skipped", report.skipped.length, {
                    count: (
                      <span className="font-mono tnum">
                        {formatCount(report.skipped.length)}
                      </span>
                    ),
                  })}
                </h3>
                <ul className="mt-1.5 max-h-48 overflow-auto rounded-[6px] bg-muted p-3 font-mono text-xs text-muted-foreground">
                  {report.skipped.map((s, index) => (
                    // The raw message stays reachable — hover, or the JSON
                    // report — but what is read is the translated reason.
                    // Wrapped, not truncated: a profile path alone fills the
                    // line, and the reason after it would be cut off.
                    // Keyed by position: one path can be skipped twice (two
                    // rules reaching the same file), and the list never
                    // reorders.
                    <li key={index} className="break-all" title={s.reason}>
                      {s.path} — {t(skipReasonKey(s.code))}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
  );
}
