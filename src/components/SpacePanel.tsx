import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { FolderOpen, HardDrive, Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toastError } from "@/lib/errors";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { prefersReducedMotion } from "@/components/ReclaimGauge";
import { useI18n, type TranslationKey } from "@/i18n";
import { formatDate } from "@/lib/format";
import {
  cancelOperation,
  onSpaceProgress,
  spaceReveal,
  spaceExplore,
  type ExploreKind,
  spaceScan,
  type RevealKind,
  type SpaceProgress,
  type SpaceResult,
  type SpaceRoot,
  type SandboxSummary,
} from "@/lib/api";

/// The stable root ids the back end sends (`src-tauri/src/space.rs`), in the
/// order it measures them. A root missing from this map would render its id,
/// which is why the mapping lives here and not in a template string.
const ROOT_LABEL: Record<string, TranslationKey> = {
  downloads: "space.root.downloads",
  desktop: "space.root.desktop",
  documents: "space.root.documents",
  pictures: "space.root.pictures",
  videos: "space.root.videos",
  music: "space.root.music",
};

/// The last segment of a path: what the reveal button's accessible name says,
/// because "Reveal in Explorer" repeated a hundred times names nothing.
export function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return cut === -1 ? trimmed : trimmed.slice(cut + 1);
}

function Screen({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <>
      <header className="shrink-0 px-8 pt-7 pb-5">
        <div className="flex items-center gap-3">
          <h1 className="screen-title">{t("space.title")}</h1>
          <Badge variant="outline" className="gap-1.5 text-muted-foreground">
            <HardDrive className="size-3" aria-hidden="true" />
            {t("space.readOnly")}
          </Badge>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t("space.subtitle")}</p>
      </header>
      {children}
    </>
  );
}

/// One known folder, as a bar of the breakdown. The width is relative to the
/// largest root, not to the total: six roots where one holds 95% would
/// otherwise be five invisible lines.
function RootBar({
  root,
  largest,
  still,
  selected,
  disabled,
  onSelect,
}: {
  root: SpaceRoot;
  largest: number;
  still: boolean;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  const { t, tn, formatBytes } = useI18n();
  const label = root.name in ROOT_LABEL ? t(ROOT_LABEL[root.name]) : root.name;
  return (
    <li data-testid={`space-root-${root.name}`} className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-label={label}
        aria-pressed={selected}
        disabled={disabled}
        onClick={onSelect}
        className="flex w-full flex-col gap-2 rounded-lg border bg-background/50 p-3 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring aria-pressed:border-primary aria-pressed:bg-primary/8 motion-reduce:transition-none"
      >
        <div className="flex items-baseline justify-between gap-4 text-sm">
          <span className="min-w-0 truncate" title={root.path}>
            {label}
          </span>
          <span className="shrink-0 text-muted-foreground">
            <span className="font-mono tnum text-foreground">{formatBytes(root.bytes)}</span>{" "}
            <span className="text-xs">{tn("space.rootFiles", root.files)}</span>
          </span>
        </div>
        <div className="h-2.5 w-full overflow-hidden rounded-[5px] bg-muted">
          <div
            data-testid="space-root-bar"
            className="h-full rounded-[5px]"
            style={{
              width: largest > 0 ? `${(root.bytes / largest) * 100}%` : "0%",
              background: "var(--chart-1)",
              transition: still ? "none" : "width 500ms ease-out",
            }}
          />
        </div>
      </button>
    </li>
  );
}

function RevealButton({ kind, index, path, scanId, disabled }: { kind: RevealKind; index: number; path: string; scanId: number; disabled: boolean }) {
  const { t } = useI18n();
  return (
    <Button
      variant="ghost"
      size="sm"
      data-testid={`space-reveal-${kind}-${index}`}
      aria-label={t("space.revealNamed", { name: baseName(path) })}
      title={t("space.reveal")}
      disabled={disabled}
      onClick={() => {
        // The row is stale the moment the file moves: the back end says so,
        // and the toast is where that answer belongs.
        void spaceReveal(kind, index, scanId).catch((err) => toastError(err, t, "space.revealFailed"));
      }}
    >
      <FolderOpen className="size-4" aria-hidden="true" />
      <span className="sr-only">{t("space.reveal")}</span>
    </Button>
  );
}

export function SpacePanel({
  sandbox = null,
  operationDisabled = false,
  onBusyChange,
}: {
  /// Non-null while a sandbox is active. The back end refuses `space_scan`
  /// then — the known folders it measures are the user's real ones, which no
  /// sandbox stands in for — so the screen states that instead of asking.
  sandbox?: SandboxSummary | null;
  operationDisabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
} = {}) {
  const { t, tn, tx, formatBytes, formatCount, locale } = useI18n();
  const [result, setResult] = useState<SpaceResult | null>(null);
  const [progress, setProgress] = useState<SpaceProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [measuredAt, setMeasuredAt] = useState<Date | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"size" | "name" | "modified">("size");
  /// One live region for the screen: the visible progress text repaints on
  /// every root, and making that live would read it six times over.
  const [announcement, setAnnouncement] = useState("");
  /// Events keep arriving for a moment after the command resolves; only a
  /// measurement this panel started may move the bar. Also what refuses a
  /// second Measure: `busy` takes a render to disable the button, and a fast
  /// double click lands inside that gap.
  const pending = useRef(false);
  /// The id Cancel reaches the running measurement by; null between them.
  const activeOperation = useRef<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const overviewMeasuredAt = useRef<Date | null>(null);
  const inSandbox = sandbox !== null;
  const selectedRoot = result?.scope ? result.roots.findIndex((root) => root.path === result.scope?.path) : -1;
  const location = result?.scope ? (selectedRoot >= 0 ? result.roots[selectedRoot].name : "folder") : "all";

  useEffect(() => {
    if (inSandbox) { setResult(null); setMeasuredAt(null); }
  }, [inSandbox]);

  useEffect(() => {
    let stop: (() => void) | null = null;
    let gone = false;
    onSpaceProgress((step) => {
      if (!pending.current) return;
      setProgress(step);
      setAnnouncement(
        tn("announce.spaceProgress", step.total, {
          done: formatCount(step.done),
          bytes: formatBytes(step.total_bytes),
        }),
      );
    })
      .then((unlisten) => {
        if (gone) unlisten();
        else stop = unlisten;
      })
      .catch(() => {
        // No progress feedback, but Measure itself still works.
      });
    return () => {
      gone = true;
      stop?.();
    };
  }, [tn, formatCount, formatBytes]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase(locale);
    const matches = (item: { path: string }) => item.path.toLocaleLowerCase(locale).includes(needle);
    const byName = (a: { path: string }, b: { path: string }) =>
      baseName(a.path).localeCompare(baseName(b.path), locale, { numeric: true }) ||
      a.path.localeCompare(b.path, locale);
    const files = (result?.files ?? []).filter(matches).sort((a, b) =>
      sort === "name" ? byName(a, b) :
      sort === "modified" ? (b.modified ?? -Infinity) - (a.modified ?? -Infinity) || byName(a, b) :
      b.bytes - a.bytes || byName(a, b),
    );
    const folders = (result?.folders ?? []).filter(matches).sort((a, b) =>
      sort === "name" ? byName(a, b) : b.bytes - a.bytes || byName(a, b),
    );
    return { files, folders };
  }, [result, query, sort, locale]);

  if (inSandbox) {
    return (
      <Screen>
        <div className="min-h-0 flex-1 overflow-auto px-8 pb-8">
          <div
            data-testid="space-sandbox-notice"
            className="flex max-w-xl flex-col gap-2 rounded-lg border bg-card p-5"
          >
            <p className="font-medium">{t("space.sandboxTitle")}</p>
            <p className="text-sm text-muted-foreground">{t("space.sandboxBody")}</p>
          </div>
        </div>
      </Screen>
    );
  }

  async function onMeasure(target?: { kind: ExploreKind; index: number }) {
    if (pending.current || operationDisabled) return;
    pending.current = true;
    const operationId = crypto.randomUUID();
    activeOperation.current = operationId;
    setCancelling(false);
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    setProgress(null);
    setAnnouncement(t("announce.measuring"));
    try {
      const measured = target && result
        ? await spaceExplore(result.scan_id, target.kind, target.index, operationId)
        : await spaceScan(operationId);
      setResult(measured);
      const now = new Date();
      if (!target) overviewMeasuredAt.current = now;
      setMeasuredAt(target?.kind === "overview" ? overviewMeasuredAt.current : now);
      setAnnouncement(
        tn("announce.spaceDone", measured.scope ? 1 : measured.roots.length, {
          bytes: formatBytes(measured.scope?.bytes ?? measured.roots.reduce((sum, r) => sum + r.bytes, 0)),
        }),
      );
    } catch (err) {
      if (String(err).includes("operation-cancelled")) {
        // A stop the user asked for, not a failure: the back end keeps the
        // last result, so its rows and their Explorer handles stay valid.
        setAnnouncement(t("operation.cancelledSpace"));
        toast.info(t("operation.cancelledSpace"));
      } else {
        setError(String(err));
        setAnnouncement(t("space.error"));
      }
    } finally {
      activeOperation.current = null;
      setCancelling(false);
      pending.current = false;
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  async function requestCancel() {
    const id = activeOperation.current;
    if (!id || cancelling) return;
    setCancelling(true);
    try {
      await cancelOperation(id);
    } catch (err) {
      if (activeOperation.current === id) { setCancelling(false); toastError(err, t, "operation.cancelFailed"); }
    }
  }

  const total = result ? (result.scope?.bytes ?? result.roots.reduce((sum, r) => sum + r.bytes, 0)) : 0;
  const selectLocation = (name: string) => {
    const index = result?.roots.findIndex((root) => root.name === name) ?? -1;
    void onMeasure(name === "all" ? { kind: "overview", index: 0 } : { kind: "root", index });
  };
  const largest = result ? Math.max(0, ...result.roots.map((r) => r.bytes)) : 0;
  const percent = progress && progress.total > 0 ? (progress.done / progress.total) * 100 : 0;
  const still = prefersReducedMotion();

  return (
    <Screen>
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-auto px-8 pb-8">
        <p data-testid="space-announcement" className="sr-only" role="status" aria-live="polite">
          {announcement}
        </p>

        <section className="flex flex-col gap-5 rounded-xl border bg-card p-5 shadow-sm">
          <div className="flex items-start justify-between gap-6">
            <div className="min-w-0">
              <p className="eyebrow text-muted-foreground">{t("space.total")}</p>
              {/* Before the first measure there is no figure, and "0 B" would
                  be one: the em dash the Cleanup hero shows says the same
                  thing honestly. */}
              {result || busy ? (
                <p
                  data-testid="space-total"
                  className="mt-1 font-mono tnum text-3xl font-semibold tracking-tight"
                >
                  {formatBytes(busy ? (progress?.total_bytes ?? 0) : total)}
                </p>
              ) : (
                <p
                  data-testid="space-total"
                  className="mt-1 text-3xl leading-none font-normal text-muted-foreground"
                >
                  —
                </p>
              )}
            </div>
            <Button size="lg" onClick={() => void onMeasure()} aria-busy={busy} disabled={busy || operationDisabled}>
              {busy ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t("space.measuring")}
                </>
              ) : (
                t("space.measure")
              )}
            </Button>
          </div>

          {busy ? (
            <div data-testid="space-status" className="flex flex-col gap-2.5">
              {/* No value before the first event: the total is not known yet. */}
              <div
                role="progressbar"
                aria-label={t("space.measuring")}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress ? Math.round(percent) : undefined}
                className="h-2.5 w-full overflow-hidden rounded-[5px] bg-muted"
              >
                <div
                  data-testid="space-progress-bar"
                  className="h-full rounded-[5px]"
                  style={{
                    width: `${percent}%`,
                    background: "var(--primary)",
                    transition: still ? "none" : "width 200ms linear",
                  }}
                />
              </div>
              <p className="text-sm text-muted-foreground">
                {progress ? (
                  <span data-testid="space-progress">
                    {tx("space.progress", {
                      counter: (
                        <span className="font-mono tnum">
                          {formatCount(progress.done)} / {formatCount(progress.total)}
                        </span>
                      ),
                      label:
                        progress.root in ROOT_LABEL
                          ? t(ROOT_LABEL[progress.root])
                          : progress.root,
                    })}
                  </span>
                ) : (
                  // Between the click and the first event: the roots are only
                  // known once the shell has resolved them.
                  t("space.measuring")
                )}
              </p>
              <Button
                variant="outline"
                className="self-start"
                disabled={cancelling}
                onClick={() => void requestCancel()}
              >
                {t(cancelling ? "operation.cancelling" : "operation.cancel")}
              </Button>
            </div>
          ) : result ? (
            <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {result.roots.map((root, index) => (
                <RootBar
                  key={root.name}
                  root={root}
                  largest={largest}
                  still={still}
                  selected={location === root.name}
                  disabled={operationDisabled}
                  onSelect={() => void onMeasure(location === root.name ? { kind: "overview", index: 0 } : { kind: "root", index })}
                />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t("space.empty")}</p>
          )}
        </section>

        {result && !busy && (
          <>
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-lg border bg-card px-4 py-3">
                <p className="text-xs text-muted-foreground">{t("space.fileCount")}</p>
                <p className="mt-1 font-mono tnum text-xl font-semibold">
                  {formatCount(result.scope?.files ?? result.roots.reduce((sum, root) => sum + root.files, 0))}
                </p>
              </div>
              <div className="rounded-lg border bg-card px-4 py-3">
                <p className="text-xs text-muted-foreground">{t("space.folderCount")}</p>
                <p className="mt-1 font-mono tnum text-xl font-semibold">{formatCount(result.scope ? 1 : result.roots.length)}</p>
              </div>
            </div>
            <section className="flex flex-col gap-2" aria-label={t("space.search")}>
              <div className="relative">
                <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" aria-hidden="true" />
                <input
                  type="search"
                  aria-label={t("space.search")}
                  placeholder={t("space.search")}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  className="h-9 w-full rounded-md border bg-card pr-3 pl-9 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={t("space.location")}
                  value={location}
                  disabled={operationDisabled}
                  onChange={(event) => selectLocation(event.target.value)}
                  className="h-9 rounded-md border bg-card px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
                >
                  <option value="all">{t("space.allLocations")}</option>
                  {location === "folder" && <option value="folder">{baseName(result.scope!.path)}</option>}
                  {result.roots.map((root) => (
                    <option key={root.name} value={root.name}>
                      {root.name in ROOT_LABEL ? t(ROOT_LABEL[root.name]) : root.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={t("space.sort")}
                  value={sort}
                  onChange={(event) => setSort(event.target.value as typeof sort)}
                  className="h-9 rounded-md border bg-card px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
                >
                  <option value="size">{t("space.sort.size")}</option>
                  <option value="name">{t("space.sort.name")}</option>
                  <option value="modified">{t("space.sort.modified")}</option>
                </select>
                {(query || location !== "all" || sort !== "size") && (
                  <Button variant="ghost" size="sm" disabled={operationDisabled} onClick={() => { setQuery(""); setSort("size"); if (result.scope) selectLocation("all"); }}>
                    {t("common.resetFilters")}
                  </Button>
                )}
                <p className="ml-auto text-xs text-muted-foreground" role="status">
                  {t("space.filtered", { files: tn("space.shownFiles", filtered.files.length), folders: tn("space.shownFolders", filtered.folders.length) })}
                </p>
              </div>
              {result.scope && <p data-testid="space-scope" className="break-all text-sm font-medium">{t("space.scope", { path: result.scope.path })}</p>}
              <p className="text-xs text-muted-foreground">{t("space.topLimit")}</p>
              {measuredAt && (
                <p className="text-xs text-muted-foreground">
                  {t("space.measuredAt", { time: measuredAt.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) })}
                </p>
              )}
            </section>
            {filtered.files.length === 0 && filtered.folders.length === 0 && (
              <p data-testid="space-no-matches" className="rounded-lg border border-dashed p-5 text-sm text-muted-foreground">
                {t("space.noMatches")}
              </p>
            )}
          </>
        )}

        {error && (
          <div
            data-testid="space-error"
            role="alert"
            className="flex max-w-xl flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/8 p-5"
          >
            <p className="font-medium">{t("space.error")}</p>
            <p className="font-mono text-xs text-muted-foreground">{error}</p>
          </div>
        )}

        {result && result.skipped_roots.length > 0 && (
          <p data-testid="space-skipped-roots" className="text-sm text-warning-foreground">
            {t("space.skippedRoots", {
              names: result.skipped_roots
                .map((name) => (name in ROOT_LABEL ? t(ROOT_LABEL[name]) : name))
                .join(", "),
            })}
          </p>
        )}

        {result && result.skipped_files > 0 && (
          <p data-testid="space-skipped-files" className="text-xs text-muted-foreground">
            {tn("space.skippedFiles", result.skipped_files)}
          </p>
        )}

        {result && !busy && filtered.files.length > 0 && (
          <section data-testid="space-files" className="flex flex-col gap-3">
            <h2 className="text-base font-semibold tracking-tight">{t("space.files")}</h2>
            <div className="overflow-hidden rounded-lg border bg-card">
              <Table className="table-fixed">
                <TableCaption className="sr-only">{t("space.filesCaption")}</TableCaption>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="eyebrow px-4 text-muted-foreground">
                      {t("space.colPath")}
                    </TableHead>
                    <TableHead className="eyebrow w-28 px-4 text-right text-muted-foreground">
                      {t("space.colSize")}
                    </TableHead>
                    <TableHead className="eyebrow w-32 px-4 text-muted-foreground">
                      {t("space.colModified")}
                    </TableHead>
                    <TableHead className="eyebrow w-20 px-4 text-right text-muted-foreground">
                      {t("space.colReveal")}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.files.map((file) => (
                    <TableRow key={file.index} data-testid={`space-file-${file.index}`}>
                      <TableCell className="h-11 px-4 font-mono text-xs text-muted-foreground">
                        <div className="truncate" title={file.path}>
                          {file.path}
                        </div>
                      </TableCell>
                      <TableCell className="h-11 px-4 text-right font-mono tnum text-sm">
                        {formatBytes(file.bytes)}
                      </TableCell>
                      <TableCell className="h-11 px-4 text-sm text-muted-foreground">
                        {file.modified === null
                          ? t("space.unknownDate")
                          : formatDate(file.modified, locale)}
                      </TableCell>
                      <TableCell className="h-11 px-4 text-right">
                        <RevealButton kind="file" index={file.index} path={file.path} scanId={result.scan_id} disabled={operationDisabled} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </section>
        )}

        {result && !busy && filtered.folders.length > 0 && (
          <section data-testid="space-folders" className="flex flex-col gap-3">
            <h2 className="text-base font-semibold tracking-tight">{t("space.folders")}</h2>
            <div className="overflow-hidden rounded-lg border bg-card">
              <Table className="table-fixed">
                <TableCaption className="sr-only">{t("space.foldersCaption")}</TableCaption>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="eyebrow px-4 text-muted-foreground">
                      {t("space.colPath")}
                    </TableHead>
                    <TableHead className="eyebrow w-28 px-4 text-right text-muted-foreground">
                      {t("space.colSize")}
                    </TableHead>
                    <TableHead className="eyebrow w-32 px-4 text-muted-foreground">
                      {t("space.colContents")}
                    </TableHead>
                    <TableHead className="eyebrow w-20 px-4 text-right text-muted-foreground">
                      {t("space.colReveal")}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.folders.map((folder) => (
                    <TableRow key={folder.index} data-testid={`space-folder-${folder.index}`}>
                      <TableCell className="h-11 px-4 font-mono text-xs text-muted-foreground">
                        <button type="button" className="block max-w-full truncate text-left underline decoration-dotted underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring" title={folder.path} aria-label={t("space.exploreNamed", { name: baseName(folder.path) })} disabled={operationDisabled} onClick={() => void onMeasure({ kind: "folder", index: folder.index })}>
                          {folder.path}
                        </button>
                      </TableCell>
                      <TableCell className="h-11 px-4 text-right font-mono tnum text-sm">
                        {formatBytes(folder.bytes)}
                      </TableCell>
                      <TableCell className="h-11 px-4 text-sm text-muted-foreground">
                        {tn("space.rootFiles", folder.files)}
                      </TableCell>
                      <TableCell className="h-11 px-4 text-right">
                        <RevealButton kind="folder" index={folder.index} path={folder.path} scanId={result.scan_id} disabled={operationDisabled} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </section>
        )}
      </div>
    </Screen>
  );
}
