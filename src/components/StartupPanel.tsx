import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw, Search } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useI18n, type TranslationKey } from "@/i18n";
import { toastError } from "@/lib/errors";
import {
  listStartup,
  setStartupEnabled,
  type SandboxSummary,
  type StartupEntry,
  type StartupSource,
} from "@/lib/api";

const SOURCE_LABEL: Record<StartupSource, TranslationKey> = {
  run: "startup.source.run",
  "run-once": "startup.source.run-once",
  folder: "startup.source.folder",
};

function Screen({
  subtitle,
  children,
}: {
  subtitle: string;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  return (
    <>
      <header className="shrink-0 px-8 pt-7 pb-5">
        <h1 className="screen-title">{t("startup.title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
        {/* The MVP scope is a subset of the Task Manager Startup tab: saying
            so avoids sending the user hunting for an entry that cannot be
            there. */}
        <p data-testid="startup-scope" className="mt-2 text-xs text-muted-foreground">
          {t("startup.scope")}
        </p>
      </header>
      <div className="min-h-0 flex-1 overflow-auto px-8 pb-8">{children}</div>
    </>
  );
}

export function StartupPanel({
  sandbox = null,
  operationDisabled = false,
  onBusyChange,
}: {
  /// Non-null while a sandbox is active. The backend refuses both startup
  /// commands then — they read and write the real registry, which no sandbox
  /// can stand in for — so the screen states that instead of asking.
  sandbox?: SandboxSummary | null;
  operationDisabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
} = {}) {
  const { t, tn, formatCount } = useI18n();
  const [entries, setEntries] = useState<StartupEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "enabled" | "disabled" | "readOnly">("all");
  const operationPending = useRef(false);
  /// The switch flipping under the pointer is the whole feedback a sighted
  /// user gets. Said out loud here, because the toast lives in the shell and a
  /// row toggle must report its own outcome.
  const [announcement, setAnnouncement] = useState("");
  const inSandbox = sandbox !== null;

  const refresh = useCallback(async () => {
    if (operationPending.current || operationDisabled || inSandbox) return;
    operationPending.current = true;
    setLoading(true);
    onBusyChange?.(true);
    try {
      setEntries(await listStartup());
      setError(null);
    } catch (err) {
      setError(String(err));
    } finally {
      operationPending.current = false;
      setLoading(false);
      onBusyChange?.(false);
    }
  }, [inSandbox, operationDisabled, onBusyChange]);

  useEffect(() => {
    if (inSandbox) return;
    void refresh();
  }, [refresh, inSandbox]);

  if (inSandbox) {
    return (
      <Screen subtitle={t("startup.subtitle")}>
        <div
          data-testid="startup-sandbox-notice"
          className="flex max-w-xl flex-col gap-2 rounded-lg border bg-card p-5"
        >
          <p className="font-medium">{t("startup.sandboxTitle")}</p>
          <p className="text-sm text-muted-foreground">
            {t("startup.sandboxBody")}
          </p>
        </div>
      </Screen>
    );
  }

  async function onToggle(entry: StartupEntry, next: boolean) {
    if (operationPending.current || operationDisabled || entry.source === "run-once") return;
    operationPending.current = true;
    setPending(entry.id);
    onBusyChange?.(true);
    // Optimistic: put back by the refresh, or by the catch on failure.
    setEntries((prev) =>
      prev.map((e) => (e.id === entry.id ? { ...e, enabled: next } : e))
    );
    try {
      await setStartupEnabled(entry.id, next);
      try {
        setEntries(await listStartup());
        setError(null);
      } catch (err) {
        setError(String(err));
      }
      const done = t(next ? "startup.enabled" : "startup.disabled", {
        name: entry.name,
      });
      setAnnouncement(done);
      toast.success(done);
    } catch (err) {
      setEntries((prev) =>
        prev.map((e) => (e.id === entry.id ? { ...e, enabled: entry.enabled } : e))
      );
      setAnnouncement(t("startup.changeFailed", { name: entry.name }));
      toastError(err, t, "startup.changeFailed", { name: entry.name });
    } finally {
      operationPending.current = false;
      setPending(null);
      onBusyChange?.(false);
    }
  }

  if (error) {
    return (
      <Screen subtitle={t("startup.subtitle")}>
        <div
          data-testid="startup-error"
          role="alert"
          className="flex max-w-xl flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/8 p-5"
        >
          <p className="font-medium">{t("startup.error")}</p>
          <p className="font-mono text-xs text-muted-foreground">{error}</p>
          <Button variant="outline" disabled={loading || operationDisabled} onClick={() => void refresh()}>
            {t("common.retry")}
          </Button>
        </div>
      </Screen>
    );
  }

  if (loading && entries.length === 0) {
    return (
      <Screen subtitle={t("startup.subtitle")}>
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          {t("startup.loading")}
        </p>
      </Screen>
    );
  }

  if (entries.length === 0) {
    return (
      <Screen subtitle={t("startup.subtitle")}>
        <p data-testid="startup-empty" className="text-sm text-muted-foreground">
          {t("startup.empty")}
        </p>
        <Button className="mt-3" variant="outline" disabled={loading || operationDisabled} onClick={() => void refresh()}>
          <RefreshCw className="size-4" aria-hidden="true" />
          {t("common.refresh")}
        </Button>
      </Screen>
    );
  }

  const enabled = entries.filter((e) => e.enabled).length;
  const readOnly = entries.filter((entry) => entry.source === "run-once").length;
  const needle = query.trim().toLowerCase();
  const visible = entries.filter((entry) =>
    (entry.name.toLowerCase().includes(needle) || entry.command.toLowerCase().includes(needle)) &&
    (filter === "all" || (filter === "readOnly" ? entry.source === "run-once" :
      filter === "enabled" ? entry.enabled : !entry.enabled)),
  );
  const busy = loading || pending !== null || operationDisabled;

  return (
    <Screen
      subtitle={tn("startup.summary", entries.length, {
        enabled: tn("startup.summaryEnabled", enabled),
      })}
    >
      <div className="mb-5 grid grid-cols-3 gap-3">
        {([
          ["startup.enabledCount", enabled],
          ["startup.disabledCount", entries.length - enabled],
          ["startup.readOnlyCount", readOnly],
        ] as const).map(([label, count]) => (
          <div key={label} className="rounded-lg border bg-card px-4 py-3">
            <p className="text-xs text-muted-foreground">{t(label)}</p>
            <p className="mt-1 font-mono tnum text-2xl font-semibold">{formatCount(count)}</p>
          </div>
        ))}
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" aria-hidden="true" />
          <input
            type="search"
            aria-label={t("startup.search")}
            placeholder={t("startup.search")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-9 w-full rounded-md border bg-card pr-3 pl-9 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
          />
        </div>
        <select
          aria-label={t("startup.filter")}
          value={filter}
          onChange={(event) => setFilter(event.target.value as typeof filter)}
          className="h-9 rounded-md border bg-card px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
        >
          <option value="all">{t("startup.filter.all")}</option>
          <option value="enabled">{t("startup.filter.enabled")}</option>
          <option value="disabled">{t("startup.filter.disabled")}</option>
          <option value="readOnly">{t("startup.filter.readOnly")}</option>
        </select>
        <Button variant="outline" disabled={busy} aria-busy={loading} onClick={() => void refresh()}>
          {loading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-4" aria-hidden="true" />}
          {t("common.refresh")}
        </Button>
        {(query || filter !== "all") && (
          <Button variant="ghost" size="sm" onClick={() => { setQuery(""); setFilter("all"); }}>
            {t("common.resetFilters")}
          </Button>
        )}
      </div>
      <p className="mb-3 text-xs text-muted-foreground" role="status">
        {tn("startup.visibleCount", entries.length, { visible: formatCount(visible.length) })}
      </p>
      <div className="overflow-hidden rounded-lg border bg-card">
        <p data-testid="startup-announcement" className="sr-only" role="status" aria-live="polite">
          {announcement}
        </p>
        {/* table-fixed: Windows commands are long, and without this they push
            the source and the switch out of the window. */}
        <Table className="table-fixed">
          {/* Named, not just drawn: a screen reader announces a table by its
              caption before reading a single cell. */}
          <TableCaption className="sr-only">{t("startup.caption")}</TableCaption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="eyebrow w-[30%] px-4 text-muted-foreground">
                {t("startup.colName")}
              </TableHead>
              <TableHead className="eyebrow px-4 text-muted-foreground">
                {t("startup.colCommand")}
              </TableHead>
              <TableHead className="eyebrow w-[9.5rem] px-4 text-muted-foreground">
                {t("startup.colSource")}
              </TableHead>
              <TableHead className="eyebrow w-20 px-4 text-right text-muted-foreground">
                {t("startup.colEnabled")}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((entry) => {
              const readOnly = entry.source === "run-once";
              return (
                <TableRow
                  key={entry.id}
                  data-testid={`startup-row-${entry.id}`}
                  title={readOnly ? t("startup.readOnly") : undefined}
                  className={readOnly ? "text-muted-foreground" : undefined}
                >
                  <TableCell className="h-11 px-4 text-sm font-medium">
                    <div className="truncate" title={entry.name}>
                      {entry.name}
                    </div>
                  </TableCell>
                  <TableCell className="h-11 px-4 font-mono text-xs text-muted-foreground">
                    <div className="truncate" title={entry.command}>
                      {entry.command}
                    </div>
                  </TableCell>
                  <TableCell className="h-11 px-4">
                    <Badge variant="outline" className="max-w-full text-muted-foreground">
                      <span className="truncate">{t(SOURCE_LABEL[entry.source])}</span>
                    </Badge>
                  </TableCell>
                  <TableCell className="h-11 px-4 text-right">
                    <Switch
                      aria-label={t("startup.enable", { name: entry.name })}
                      checked={entry.enabled}
                      disabled={readOnly || busy}
                      onCheckedChange={(next) => void onToggle(entry, next)}
                    />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      {visible.length === 0 && (
        <p className="mt-3 rounded-lg border border-dashed p-5 text-sm text-muted-foreground">
          {t("startup.noMatches")}
        </p>
      )}
    </Screen>
  );
}
