import { useMemo, useState } from "react";
import { ClipboardCopy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { clearCleanHistory, exportCleanHistory, readCleanHistory } from "@/lib/clean-history";
import { MODE_LABEL } from "@/lib/report";

interface CleaningHistoryProps {
  sandbox?: boolean;
  /** Increment after recordCleanHistory so a mounted panel sees the new entry. */
  revision?: number;
  disabled?: boolean;
}

export function CleaningHistory(props: CleaningHistoryProps) {
  return <HistoryEntries key={props.sandbox ? "sandbox" : "profile"} {...props} />;
}

function HistoryEntries({ sandbox = false, revision = 0, disabled = false }: CleaningHistoryProps) {
  const { t, locale, formatBytes, formatCount } = useI18n();
  const [cleared, setCleared] = useState(0);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const entries = useMemo(() => readCleanHistory(sandbox), [sandbox, revision, cleared]);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const durations = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });

  async function copy() {
    try {
      await navigator.clipboard.writeText(exportCleanHistory(entries));
      setFailed(false);
      setMessage(t("history.copied"));
    } catch {
      setFailed(true);
      setMessage(t("history.copyFailed"));
    }
  }

  function clear() {
    if (disabled) return;
    if (!clearCleanHistory(sandbox)) {
      setFailed(true);
      setMessage(t("history.storageFailed"));
      return;
    }
    setCleared((value) => value + 1);
    setFailed(false);
    setMessage(t("history.cleared"));
  }

  return (
    <details className="rounded-lg border bg-card px-4 py-3">
      <summary className="cursor-pointer text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring">
        {t("history.title")}
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">{t("history.help")}</p>
        {sandbox && <p className="text-xs text-muted-foreground">{t("localData.sandbox")}</p>}
        {entries.length === 0 ? <p className="text-sm text-muted-foreground">{t("history.empty")}</p> : (
          <>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void copy()}>
                <ClipboardCopy aria-hidden="true" />{t("history.copy")}
              </Button>
              <Button variant="ghost" size="sm" disabled={disabled} onClick={clear}>{t("history.clear")}</Button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <caption className="sr-only">{t("history.title")}</caption>
                <thead className="text-muted-foreground">
                  <tr>
                    <th scope="col" className="py-2 pr-3">{t("history.date")}</th>
                    <th scope="col" className="py-2 pr-3">{t("history.mode")}</th>
                    <th scope="col" className="py-2 pr-3">{t("history.status")}</th>
                    <th scope="col" className="py-2 pr-3">{t("history.duration")}</th>
                    <th scope="col" className="py-2 pr-3">{t("history.files")}</th>
                    <th scope="col" className="py-2 pr-3">{t("history.permanent")}</th>
                    <th scope="col" className="py-2 pr-3">{t("history.recycled")}</th>
                    <th scope="col" className="py-2">{t("history.skipped")}</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((entry, index) => (
                    <tr key={`${entry.completedAt}-${index}`} className="border-t">
                      <td className="py-2 pr-3 whitespace-nowrap"><time dateTime={entry.completedAt}>{dates.format(new Date(entry.completedAt))}</time></td>
                      <td className="py-2 pr-3">{t(MODE_LABEL[entry.mode])}</td>
                      <td className="py-2 pr-3">{t(entry.status === "cancelled" ? "history.cancelled" : "history.completed")}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">{t("history.seconds", { seconds: durations.format(entry.durationMs / 1000) })}</td>
                      <td className="py-2 pr-3 font-mono tnum">{formatCount(entry.filesProcessed)}</td>
                      <td className="py-2 pr-3 font-mono tnum whitespace-nowrap">{formatBytes(entry.bytesPermanentlyRemoved)}</td>
                      <td className="py-2 pr-3 font-mono tnum whitespace-nowrap">{formatBytes(entry.bytesRecycled)}</td>
                      <td className="py-2 font-mono tnum">{formatCount(entry.filesSkipped)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {message && <p role={failed ? "alert" : "status"} className="text-xs text-muted-foreground">{message}</p>}
      </div>
    </details>
  );
}
