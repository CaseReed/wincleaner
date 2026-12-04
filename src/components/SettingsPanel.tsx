import { useEffect, useId, useRef, useState } from "react";
import { Check, Copy, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  appMode,
  canInstallUpdate,
  checkForUpdates,
  installUpdate,
  listExclusions,
  onUpdateProgress,
  listRules,
  removeExclusion,
  removeOrphanedExclusions,
  sandboxOrphans,
  type Exclusion,
  sandboxRemoveOrphans,
  type RuleSummary,
  type SandboxOrphan,
  type SandboxSummary,
  type UpdateCheck,
} from "@/lib/api";
import { useI18n, type LanguagePreference, type TranslationKey } from "@/i18n";
import { toastError } from "@/lib/errors";
import { ruleLabel } from "@/lib/rule-i18n";
import {
  clearPendingUpdate,
  installErrorKey,
  markPendingUpdate,
  progressPercent,
  readAutoCheck,
  toPlainText,
  updateErrorKey,
  writeAutoCheck,
} from "@/lib/updates";
import whatsNew from "@/generated/whats-new.json";
import { readTelemetry, telemetryEnabled, writeTelemetry } from "@/lib/telemetry";

const GITHUB_URL = "https://github.com/CaseReed/wincleaner";
const WINAPP2_URL = "https://github.com/MoscaDotTo/Winapp2";

function Section({
  title,
  testId,
  children,
}: {
  title: string;
  testId?: string;
  children: React.ReactNode;
}) {
  const titleId = useId();
  return (
    <section
      data-testid={testId}
      /// Five stacked cards with no names is five anonymous regions to a
      /// screen reader: each takes the name of its own heading.
      aria-labelledby={titleId}
      className="max-w-3xl rounded-lg border bg-card p-5"
    >
      <h2 id={titleId} className="eyebrow text-muted-foreground">{title}</h2>
      <div className="mt-3 flex flex-col gap-2 text-sm">{children}</div>
    </section>
  );
}

/// What the Check for updates button is doing right now. The `result` and
/// `error` states are what the last check returned, kept until the next one.
type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "result"; check: UpdateCheck }
  | { kind: "error"; code: string };

/// Where an install stands. Nothing is downloaded before `confirming` has been
/// answered: the startup check only ever notifies (docs/design-updater.md §5).
type InstallState =
  | { kind: "idle" }
  | { kind: "confirming" }
  | { kind: "downloading"; percent: number | null }
  | { kind: "installing" }
  | { kind: "error"; code: string };

/// Download and install, for a copy that can update itself. Two steps on
/// purpose: the button only opens the confirmation, and Cancel takes the
/// button's place, so a double-click cannot start a download.
function InstallUpdate({ version, disabled }: { version: string; disabled: boolean }) {
  const { t } = useI18n();
  const [install, setInstall] = useState<InstallState>({ kind: "idle" });
  const titleId = useId();

  async function onConfirm() {
    setInstall({ kind: "downloading", percent: null });
    let stop: (() => void) | null = null;
    try {
      stop = await onUpdateProgress((progress) => {
        const percent = progressPercent(progress.downloaded, progress.total);
        setInstall(percent === 100 ? { kind: "installing" } : { kind: "downloading", percent });
      });
    } catch {
      // No progress events: the bar stays indeterminate, the install still runs.
    }
    // Read on the next start: a version that did not change means the
    // installer did not finish.
    markPendingUpdate(version);
    try {
      // On success the application closes here and the installer reopens it.
      await installUpdate(version);
    } catch (err) {
      clearPendingUpdate();
      setInstall({ kind: "error", code: typeof err === "string" ? err : "failed" });
    } finally {
      stop?.();
    }
  }

  if (install.kind === "confirming") {
    return (
      <div
        data-testid="install-confirm"
        role="group"
        aria-labelledby={titleId}
        className="flex flex-col gap-2 rounded-md border p-3"
      >
        <p id={titleId} className="font-medium">
          {t("updates.install.confirmTitle", { version })}
        </p>
        <p className="text-muted-foreground">{t("updates.install.confirmBody")}</p>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => setInstall({ kind: "idle" })}>
            {t("common.cancel")}
          </Button>
          <Button data-testid="install-now" disabled={disabled} onClick={() => void onConfirm()}>
            {t("updates.install.confirm")}
          </Button>
        </div>
      </div>
    );
  }

  if (install.kind === "downloading" || install.kind === "installing") {
    const percent = install.kind === "installing" ? 100 : install.percent;
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <div
          role="progressbar"
          aria-label={t("updates.install.button")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
          className="h-2 w-full max-w-sm overflow-hidden rounded-full bg-muted"
        >
          <div
            className={percent === null ? "h-full w-1/3 animate-pulse rounded-full bg-primary" : "h-full rounded-full bg-primary"}
            style={percent === null ? undefined : { width: `${percent}%` }}
          />
        </div>
        <p data-testid="install-status" role="status" className="text-muted-foreground">
          {install.kind === "installing"
            ? t("updates.install.installing")
            : percent === null
              ? t("updates.install.downloadingUnknown")
              : t("updates.install.downloading", { percent: String(percent) })}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button
          data-testid="install-update"
          disabled={disabled}
          onClick={() => setInstall({ kind: "confirming" })}
        >
          {t("updates.install.button")}
        </Button>
      </div>
      {install.kind === "error" && (
        <p data-testid="install-status" role="status" className="text-muted-foreground">
          {t(installErrorKey(install.code))}
        </p>
      )}
    </div>
  );
}

/// The only screen in WinCleaner that reaches the network itself, and only
/// on a click: the switch below arms a check for the *next* start, it never fires
/// one here. `initialCheck` is what the startup check found, so the update
/// its notice announced is already on screen when the user follows it here.
function UpdatesSection({
  initialCheck = null,
  operationDisabled = false,
}: {
  initialCheck?: UpdateCheck | null;
  operationDisabled?: boolean;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<UpdateState>(
    initialCheck ? { kind: "result", check: initialCheck } : { kind: "idle" },
  );
  const [autoCheck, setAutoCheck] = useState(readAutoCheck);
  const [copied, setCopied] = useState(false);
  const [canInstall, setCanInstall] = useState(false);

  useEffect(() => {
    // False until told otherwise: a copy that cannot install keeps the link.
    void canInstallUpdate()
      .then(setCanInstall)
      .catch(() => {});
  }, []);

  async function onCheck() {
    setState({ kind: "checking" });
    setCopied(false);
    try {
      setState({ kind: "result", check: await checkForUpdates() });
    } catch (err) {
      // The backend rejects with a stable code; anything else is a broken IPC
      // call, which reads as "could not reach GitHub" just as truthfully.
      setState({ kind: "error", code: typeof err === "string" ? err : "offline" });
    }
  }

  async function onCopy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      toast.success(t("updates.copied"));
    } catch {
      // No clipboard permission, or no clipboard at all: the URL is on screen
      // as text and can be selected by hand.
      toast.error(t("updates.copyFailed"));
    }
  }

  function onToggleAuto(next: boolean) {
    setAutoCheck(next);
    writeAutoCheck(next);
  }

  const checking = state.kind === "checking";

  return (
    <>
      <p className="font-medium">
        WinCleaner <span data-testid="updates-current">{whatsNew.version}</span>
      </p>

      <div className="mt-1 flex items-center gap-3">
        <Button
          data-testid="check-updates"
          onClick={() => void onCheck()}
          aria-busy={checking}
          disabled={checking}
        >
          {checking ? (
            <>
              <Loader2 className="size-4 animate-spin" />
              {t("updates.checking")}
            </>
          ) : (
            t("updates.check")
          )}
        </Button>
      </div>

      {state.kind === "error" && (
        <p data-testid="update-status" role="status" className="text-muted-foreground">
          {t(updateErrorKey(state.code))}
        </p>
      )}

      {state.kind === "result" && !state.check.is_newer && (
        <p data-testid="update-status" role="status" className="text-muted-foreground">
          {t("updates.upToDate", { version: state.check.current })}
        </p>
      )}

      {state.kind === "result" && state.check.is_newer && (
        <div className="flex flex-col gap-2">
          <p data-testid="update-status" role="status" className="font-medium">
            {t("updates.available", { version: state.check.latest ?? "" })}
          </p>
          {state.check.published_at && (
            // Display only, and deliberately not localised: the first ten
            // characters of the ISO timestamp GitHub returns.
            <p data-testid="update-published" className="text-muted-foreground">
              {t("updates.published", { date: state.check.published_at.slice(0, 10) })}
            </p>
          )}
          {state.check.notes && (
            // Plain text, as everywhere else here: no markdown renderer and no
            // HTML, so a spoofed release body has nothing to inject into
            // (docs/design-updater.md §3).
            <p
              data-testid="update-notes"
              className="text-sm whitespace-pre-wrap text-muted-foreground"
            >
              {toPlainText(state.check.notes)}
            </p>
          )}
          {canInstall && state.check.latest ? (
            // Keyed by version: a newer check starts from a fresh button.
            <InstallUpdate
              key={state.check.latest}
              version={state.check.latest}
              disabled={operationDisabled}
            />
          ) : (
            <p data-testid="install-manual" className="text-muted-foreground">
              {t("updates.install.manual")}
            </p>
          )}
          {state.check.url && (
            <div className="flex items-center gap-2">
              <span data-testid="update-url" className="font-mono text-xs text-muted-foreground">
                {state.check.url}
              </span>
              <Button
                data-testid="copy-update-url"
                variant="outline"
                size="sm"
                onClick={() => void onCopy(state.check.url!)}
              >
                {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                {t("updates.copyLink")}
              </Button>
            </div>
          )}
        </div>
      )}

      <label className="mt-2 flex items-center gap-3">
        <Switch
          data-testid="auto-check"
          aria-label={t("updates.autoCheck")}
          checked={autoCheck}
          onCheckedChange={onToggleAuto}
        />
        <span>{t("updates.autoCheck")}</span>
      </label>
      <p data-testid="auto-check-privacy" className="text-xs text-muted-foreground">
        {t("updates.autoCheckPrivacy")}
      </p>
    </>
  );
}

/// The one screen that can switch the whole engine off the user's own profile.
/// Fully controlled: entering and leaving are the parent's business, because
/// the sandbox is application state — the banner and the Startup screen read
/// it too.
function SandboxSection({
  sandbox,
  busy = false,
  disabled = false,
  onEnterSandbox,
  onLeaveSandbox,
}: {
  sandbox: SandboxSummary | null;
  /// Creating or removing the profile is in flight: both write or delete a few
  /// hundred files, and a second click would race the first.
  busy?: boolean;
  disabled?: boolean;
  onEnterSandbox?: () => void;
  onLeaveSandbox?: () => void;
}) {
  const { t, tx, txn, formatCount } = useI18n();
  return (
    <>
      <p className="text-muted-foreground">{t("sandboxSection.what")}</p>
      <p className="text-muted-foreground">{t("sandboxSection.active")}</p>

      {sandbox ? (
        <>
          <p data-testid="sandbox-root" className="font-mono text-xs break-all">
            {sandbox.root}
          </p>
          <p className="text-muted-foreground">
            {tx("sandboxSection.counts", {
              junk: txn("sandboxSection.countJunk", sandbox.junk, {
                count: <span className="font-mono tnum">{formatCount(sandbox.junk)}</span>,
              }),
              sentinels: txn("sandboxSection.countSentinels", sandbox.sentinels, {
                count: <span className="font-mono tnum">{formatCount(sandbox.sentinels)}</span>,
              }),
              rules: txn("sandboxSection.countRules", sandbox.winapp2_rules, {
                count: (
                  <span className="font-mono tnum">
                    {formatCount(sandbox.winapp2_rules)}
                  </span>
                ),
              }),
            })}
          </p>
          <div className="mt-1 flex items-center gap-3">
            <Button variant="outline" onClick={onLeaveSandbox} aria-busy={busy} disabled={busy || disabled}>
              {busy ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t("sandboxSection.removing")}
                </>
              ) : (
                t("sandboxSection.leave")
              )}
            </Button>
          </div>
        </>
      ) : (
        <div className="mt-1 flex items-center gap-3">
          <Button data-testid="create-sandbox" onClick={onEnterSandbox} aria-busy={busy} disabled={busy || disabled}>
            {busy ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t("sandboxSection.creating")}
              </>
            ) : (
              t("sandboxSection.create")
            )}
          </Button>
        </div>
      )}
    </>
  );
}

/// Sandbox directories a previous run left in %TEMP% without removing them: a
/// crash, a kill, a close the back end could not finish in time. Startup
/// sweeps them on its own — this is the line that lets a user who has just
/// watched it happen be rid of them without restarting.
///
/// Absent, not empty, when there is nothing to clean up: a permanent "0 old
/// sandbox folders" would be a scab on a screen most users open once.
/// The exclusions the user built from "Show the paths", and the only way to
/// undo one. Patterns are shown verbatim, in their `%VAR%\…` form: that is
/// what is actually stored, and showing a resolved absolute path here would
/// put back on screen the very thing the storage format avoids.
/// `exclusion.added` is `YYYY-MM-DD` (a date, not an instant): parsed as a
/// local date rather than handed to `new Date(string)`, which reads a bare
/// `YYYY-MM-DD` as UTC midnight and can print the day before in a timezone
/// west of UTC.
function parseLocalDate(isoDate: string): Date {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(year, month - 1, day);
}

/// What `busy` holds while the orphans go, in place of a pattern: a stored
/// pattern always starts with `%VAR%`, so it can never be this.
const REMOVING_ORPHANS = "orphans";

function ExclusionsSection({ disabled, onChange, onBusyChange }: {
  disabled: boolean;
  onChange?: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t, tn, tx, language, locale } = useI18n();
  const [exclusions, setExclusions] = useState<Exclusion[] | null>(null);
  const [rules, setRules] = useState<RuleSummary[]>([]);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const pending = useRef(false);

  useEffect(() => {
    void listExclusions()
      .then(setExclusions)
      .catch(() => setFailed(true));
    // Best-effort: a rule catalogue that fails to load just leaves every
    // exclusion showing the back end's own (English) `rule_label`.
    void listRules()
      .then(setRules)
      .catch(() => {});
  }, []);

  async function onRemove(exclusion: Exclusion) {
    if (pending.current || disabled) return;
    pending.current = true;
    setBusy(exclusion.pattern);
    onBusyChange?.(true);
    try {
      await removeExclusion(exclusion.rule_id, exclusion.pattern);
      // The change is durable even if refreshing this list fails afterward.
      onChange?.();
      // Re-read rather than splice: the store on disk is the truth, and a
      // removal the back end refused must stay on screen.
      setExclusions(await listExclusions());
      toast.success(t("exclusions.removed"));
    } catch (err) {
      toastError(err, t, "exclusions.removeFailed");
    } finally {
      pending.current = false;
      setBusy(null);
      onBusyChange?.(false);
    }
  }

  /// Names nothing: the back end works out which exclusions are orphaned
  /// itself, under the same lock as the save, so an entry whose rule came back
  /// since this list was read is kept.
  async function onRemoveOrphans() {
    if (pending.current || disabled) return;
    pending.current = true;
    setBusy(REMOVING_ORPHANS);
    onBusyChange?.(true);
    try {
      const removed = await removeOrphanedExclusions();
      if (removed > 0) onChange?.();
      setExclusions(await listExclusions());
      toast.success(tn("exclusions.orphansRemoved", removed));
    } catch (err) {
      toastError(err, t, "exclusions.orphansRemoveFailed");
    } finally {
      pending.current = false;
      setBusy(null);
      onBusyChange?.(false);
    }
  }

  if (failed) {
    return <p className="text-muted-foreground">{t("exclusions.loadFailed")}</p>;
  }
  if (exclusions === null) return null;
  if (exclusions.length === 0) {
    return (
      <p data-testid="exclusions-empty" className="text-muted-foreground">
        {t("exclusions.empty")}
      </p>
    );
  }

  const orphans = exclusions.filter((exclusion) => exclusion.orphaned).length;

  return (
    <>
    {/* Only when there is something to remove, and only on a click: an
        orphan is never removed behind the user's back. */}
    {orphans > 0 && (
      <div>
        <Button
          data-testid="remove-orphaned-exclusions"
          variant="outline"
          size="sm"
          aria-busy={busy === REMOVING_ORPHANS}
          disabled={busy !== null || disabled}
          onClick={() => void onRemoveOrphans()}
        >
          {busy === REMOVING_ORPHANS ? (
            <>
              <Loader2 className="size-4 animate-spin" />
              {t("exclusions.removingOrphans")}
            </>
          ) : (
            tn("exclusions.removeOrphans", orphans)
          )}
        </Button>
      </div>
    )}
    <ul className="flex flex-col gap-2">
      {exclusions.map((exclusion) => {
        // The rule catalogue may not have loaded: the back end’s own
        // (English) label is the honest fallback.
        const rule = rules.find((r) => r.id === exclusion.rule_id);
        const label = exclusion.rule_id === "*" ? t("exclusions.global") : rule ? ruleLabel(rule, language) : exclusion.rule_label;
        // The full locale (`en-US`, `fr-FR`), as every other date and number
        // on screen is formatted, not the bare language.
        const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(
          parseLocalDate(exclusion.added),
        );
        return (
        <li
          key={`${exclusion.rule_id}${exclusion.pattern}`}
          className="flex items-center gap-3"
        >
          <div className="min-w-0 flex-1">
            <p className="truncate font-mono text-xs">{exclusion.pattern}</p>
            {exclusion.orphaned ? (
              // No label to show: the rule is gone. Its id stays in the
              // sentence, so the user can still tell which rule it was.
              <p data-testid="exclusion-orphaned" className="text-xs text-muted-foreground">
                <span className="text-warning-foreground">
                  {tx("exclusions.orphaned", {
                    rule: <span className="font-mono">{exclusion.rule_id}</span>,
                  })}
                </span>{" "}
                · {t("exclusions.addedOn", { date })}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {label} · {t("exclusions.addedOn", { date })}
              </p>
            )}
          </div>
          <Button
            variant="ghost"
            size="sm"
            aria-label={t("exclusions.remove", { pattern: exclusion.pattern })}
            aria-busy={busy === exclusion.pattern}
            disabled={busy !== null || disabled}
            onClick={() => void onRemove(exclusion)}
          >
            <X aria-hidden="true" className="size-4" />
          </Button>
        </li>
        );
      })}
    </ul>
    </>
  );
}

/// Shown only in portable mode: the one place the user can tell the two
/// layouts apart, since no path ever reaches the front end. A failure is not
/// worth a toast — the line is informative, and the stores work either way.
function PortableLine() {
  const { t } = useI18n();
  const [portable, setPortable] = useState(false);

  useEffect(() => {
    void appMode()
      .then(setPortable)
      .catch(() => {});
  }, []);

  if (!portable) return null;

  return (
    <p data-testid="app-portable" className="text-muted-foreground">
      {t("settings.portable")}
    </p>
  );
}

function SandboxOrphansLine() {
  const { t, tn, txn, formatBytes, formatCount } = useI18n();
  const [orphans, setOrphans] = useState<SandboxOrphan[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // A failure here is not worth a toast: the startup sweep is the guarantee,
    // this line is the convenience.
    void sandboxOrphans()
      .then(setOrphans)
      .catch(() => {});
  }, []);

  async function onRemove() {
    setBusy(true);
    try {
      const removed = await sandboxRemoveOrphans();
      // The back end is asked again rather than assumed empty: a directory it
      // could not remove must stay on screen.
      setOrphans(await sandboxOrphans());
      toast.success(tn("sandboxSection.orphansRemoved", removed));
    } catch (err) {
      toastError(err, t, "sandboxSection.orphansFailed");
    } finally {
      setBusy(false);
    }
  }

  if (orphans.length === 0) return null;

  const bytes = orphans.reduce((sum, orphan) => sum + orphan.size_bytes, 0);

  return (
    <div data-testid="sandbox-orphans" className="mt-1 flex items-center gap-3">
      <p className="text-muted-foreground">
        {txn("sandboxSection.orphans", orphans.length, {
          count: <span className="font-mono tnum">{formatCount(orphans.length)}</span>,
          bytes: <span className="font-mono tnum">{formatBytes(bytes)}</span>,
        })}
      </p>
      <Button variant="outline" size="sm" aria-busy={busy} disabled={busy} onClick={() => void onRemove()}>
        {busy ? (
          <>
            <Loader2 className="size-4 animate-spin" />
            {t("sandboxSection.removing")}
          </>
        ) : (
          t("common.remove")
        )}
      </Button>
    </div>
  );
}

const LANGUAGE_OPTIONS: { value: LanguagePreference; label: TranslationKey }[] = [
  { value: "system", label: "settings.languageSystem" },
  { value: "en", label: "settings.languageEn" },
  { value: "fr", label: "settings.languageFr" },
];

/// The interface language. It covers the UI chrome and, since v0.8.0, the
/// native rules' labels and descriptions (optional `label_fr`/
/// `description_fr` in `src-tauri/rules.toml`, `src/lib/rule-i18n.ts` picks
/// them). Winapp2 (community) rules, the "What's new" body extracted from
/// CHANGELOG.md at build time, and the release notes from GitHub stay in
/// English whatever is picked here.
/// The usage statistics switch. Off takes effect at once (nothing more is
/// sent, and the identifier is forgotten); on takes effect at the next start,
/// since this launch's signal was either already sent or declined.
function TelemetrySection() {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState(() => telemetryEnabled(readTelemetry()));

  function onToggle(next: boolean) {
    setEnabled(next);
    writeTelemetry(next ? "on" : "off");
  }

  return (
    <>
      <label className="flex items-center gap-3">
        <Switch
          data-testid="telemetry"
          aria-label={t("telemetry.switch")}
          checked={enabled}
          onCheckedChange={onToggle}
        />
        <span>{t("telemetry.switch")}</span>
      </label>
      <p data-testid="telemetry-what" className="text-xs text-muted-foreground">
        {t("telemetry.what")}
      </p>
      <p className="text-xs text-muted-foreground">{t("telemetry.where")}</p>
    </>
  );
}

function LanguageSection() {
  const { t, preference, setPreference } = useI18n();
  return (
    <>
      <select
        data-testid="language"
        aria-label={t("settings.language")}
        className="h-8 w-48 rounded-md border bg-card px-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
        value={preference}
        onChange={(e) => setPreference(e.target.value as LanguagePreference)}
      >
        {LANGUAGE_OPTIONS.map(({ value, label }) => (
          <option key={value} value={value}>
            {t(label)}
          </option>
        ))}
      </select>
      <p className="text-xs text-muted-foreground">{t("settings.languageNote")}</p>
    </>
  );
}

export function SettingsPanel({
  sandbox = null,
  sandboxBusy = false,
  sandboxDisabled = false,
  onEnterSandbox,
  onLeaveSandbox,
  operationDisabled = false,
  onExclusionsChange,
  onExclusionBusyChange,
  updateCheck = null,
}: {
  updateCheck?: UpdateCheck | null;
  sandbox?: SandboxSummary | null;
  sandboxBusy?: boolean;
  sandboxDisabled?: boolean;
  onEnterSandbox?: () => void;
  onLeaveSandbox?: () => void;
  operationDisabled?: boolean;
  onExclusionsChange?: () => void;
  onExclusionBusyChange?: (busy: boolean) => void;
} = {}) {
  const { t, tx } = useI18n();
  return (
    <>
      <header className="shrink-0 px-8 pt-7 pb-5">
        <h1 className="screen-title">{t("settings.title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("settings.subtitle")}</p>
      </header>
      <div className="min-h-0 flex-1 overflow-auto px-8 pb-8">
        <div className="flex flex-col gap-4">
          <Section title={t("settings.about")} testId="about">
            <p className="font-medium">
              WinCleaner <span data-testid="app-version">{whatsNew.version}</span>
            </p>
            <PortableLine />
            <p className="text-muted-foreground">{t("settings.aboutBody")}</p>
            <p className="font-mono text-xs text-muted-foreground">{GITHUB_URL}</p>
          </Section>

          <Section title={t("settings.whatsNew", { version: whatsNew.version })}>
            {/* Plain text, deliberately: no markdown renderer and no HTML, so
                release notes can never become an injection surface (see
                docs/design-updater.md §3). List items arrive as "• " text
                (scripts/extract-whats-new.mjs). */}
            <p
              data-testid="whats-new"
              className="text-sm whitespace-pre-wrap text-muted-foreground"
            >
              {whatsNew.body}
            </p>
          </Section>

          <Section title={t("settings.language")}>
            <LanguageSection />
          </Section>

          <Section title={t("settings.updates")}>
            <UpdatesSection initialCheck={updateCheck} operationDisabled={operationDisabled} />
          </Section>

          <Section title={t("settings.telemetry")} testId="telemetry-section">
            <TelemetrySection />
          </Section>

          <Section title={t("settings.sandbox")} testId="sandbox">
            <SandboxSection
              sandbox={sandbox}
              busy={sandboxBusy}
              disabled={sandboxDisabled}
              onEnterSandbox={onEnterSandbox}
              onLeaveSandbox={onLeaveSandbox}
            />
            <SandboxOrphansLine />
          </Section>

          <Section title={t("settings.exclusions")} testId="exclusions">
            {/* Keyed by the profile: entering or leaving the sandbox from this
                screen switches the exclusions store and the rule catalogue,
                so the section reads both again from scratch. */}
            <ExclusionsSection
              key={sandbox?.root ?? "real-profile"}
              disabled={operationDisabled}
              onChange={onExclusionsChange}
              onBusyChange={onExclusionBusyChange}
            />
          </Section>

          <Section title={t("settings.notices")} testId="notices">
            <p className="text-muted-foreground">{t("notices.mit")}</p>
            <p className="text-muted-foreground">
              {tx("notices.winapp2", {
                url: <span className="font-mono text-xs">{WINAPP2_URL}</span>,
              })}
            </p>
            <p className="text-muted-foreground">{t("notices.bundled")}</p>
          </Section>
        </div>
      </div>
    </>
  );
}
