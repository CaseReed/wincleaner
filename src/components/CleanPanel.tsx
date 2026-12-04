import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Info, Loader2, Search, ShieldCheck, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import whatsNew from "@/generated/whats-new.json";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ReclaimGauge, prefersReducedMotion } from "@/components/ReclaimGauge";
import { useSelectionTotals } from "@/lib/useSelectionTotals";
import { SavedSelections } from "./SavedSelections";
import { CleaningHistory } from "./CleaningHistory";
import { recordCleanHistory } from "@/lib/clean-history";
import { toastError } from "@/lib/errors";
import { CleanReportCard } from "./CleanReportCard";
import { SandboxVerdictCard } from "./SandboxVerdictCard";
export { verdictPasses } from "./SandboxVerdictCard";
import { RuleCategory } from "@/components/RuleCategory";
import { useI18n, type I18n, type TranslationKey } from "@/i18n";
import {
  buildReportData,
  buildReportJson,
  buildReportText,
  MODE_LABEL,
} from "@/lib/report";
import {
  clean,
  cancelOperation,
  filterRules,
  groupByCategory,
  addExclusion,
  listRules,
  onCleanProgress,
  onScanProgress,
  OPERATION_IN_PROGRESS,
  closeBrowser,
  quitBrowser,
  rulesSummary,
  runningBrowsers,
  sandboxVerify,
  scan,
  scanSelection,
  sortGrouped,
  type CleanMode,
  type CleanProgress,
  type ExclusionScope,
  type CleanReport,
  type RuleSummary,
  type RulesSummary,
  type RunningBrowser,
  type SandboxSummary,
  type SandboxVerdict,
  type ScanProgress,
  type ScanResult,
} from "@/lib/api";
import { ruleLabel } from "@/lib/rule-i18n";

/// Categories that start folded: `Applications` is hundreds of rows, almost all
/// of them converted Winapp2 rules that are unchecked by default, and unfolding
/// them is a deliberate act. It is NOT a "nothing selected in here" category:
/// native rules live there too (`npm.cache`, checked by default). Folding is
/// presentation only — Analyze sends every selected rule, folded or filtered
/// out of view.
const COLLAPSED_BY_DEFAULT = ["Applications"];

/// The help line under the deletion-mode picker. It used to always render
/// `mode.autoHelp`, which described Auto whatever the user had picked.
const MODE_HELP: Record<CleanMode, TranslationKey> = {
  auto: "mode.autoHelp",
  trash: "mode.trashHelp",
  permanent: "mode.permanentHelp",
};

/// What survives a trip to Space or Settings and back: the Analyze the user
/// waited minutes for, the report of the clean they just ran, and the boxes
/// they ticked. Owned by `App` so leaving the screen does not throw it away.
/// A panel rendered without the pair keeps an identical copy of its own, for
/// the life of that mount.
export interface CleanSession {
  results: ScanResult[] | null;
  analyzedAt: Date | null;
  report: CleanReport | null;
  reportRules: ScanResult[];
  reportGeneratedAt: Date | null;
  /// The mode used for this report. The picker stays editable after Clean, so
  /// a report must not change just because the next cleanup is configured.
  reportMode: CleanMode | null;
  /// `null` until `listRules` has answered and the defaults have been applied.
  /// Once set it is the user's, and a remount must not overwrite it.
  selected: Set<string> | null;
}

export const emptyCleanSession: CleanSession = {
  results: null,
  analyzedAt: null,
  report: null,
  reportRules: [],
  reportGeneratedAt: null,
  reportMode: null,
  selected: null,
};

/// One shared empty set, so "nothing ticked yet" keeps a stable identity
/// through the memos below instead of invalidating them on every render.
const NOTHING_SELECTED: Set<string> = new Set();

const SORT_KEY = "wincleaner.sortBySize";
const HINT_KEY = "wincleaner.hintDismissed";

/// `localStorage` throws in a webview with site data disabled: an unreadable
/// preference is simply "off", never a crash on the first render.
function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string, value: boolean) {
  try {
    window.localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // A preference we cannot persist is still a preference for this session:
    // nothing to report to the user.
  }
}

/// How often the live region is allowed to speak while a walk is still going,
/// besides its final event. `done % 10` never fires at all below ten rules —
/// which is the common case with a handful of rules selected — and is silent
/// for the whole run either way, so time is what actually bounds how long a
/// screen-reader user goes without an update.
const ANNOUNCE_INTERVAL_MS = 5000;

/// Whether this progress event should be spoken: the last one always is, and
/// otherwise at most one announcement per `ANNOUNCE_INTERVAL_MS`. Shared by
/// scan and clean, whose progress shapes differ only in field names.
function shouldAnnounce(lastAnnouncedAt: number, now: number, done: number, total: number): boolean {
  return done >= total || now - lastAnnouncedAt >= ANNOUNCE_INTERVAL_MS;
}

/// How long Confirm ignores clicks after the confirmation appears. Clean and
/// Confirm take the same slot at the right of the footer: the second click of
/// a double-click on Clean lands on Confirm before anyone has read the
/// sentence above it.
export const CONFIRM_ARM_MS = 500;

/// How old an Analyze may be and still be cleaned on. The confirmation states
/// the measured total, but the engine deletes whatever matches when it runs:
/// past this age, the total describes a disk that has moved on. The sentence
/// shown in its place (`clean.staleAnalysis`) names this hour.
export const ANALYSIS_MAX_AGE_MS = 60 * 60 * 1000;

/// No date, a date past `ANALYSIS_MAX_AGE_MS`, or a date in the future (the
/// clock went back): none of them says the results are recent.
export function analysisIsStale(analyzedAt: Date | null, now: number): boolean {
  if (!analyzedAt) return true;
  const age = now - analyzedAt.getTime();
  return age < 0 || age >= ANALYSIS_MAX_AGE_MS;
}

/// A refused or failed engine operation, as the inline alert shows it.
interface OperationError {
  action: "scan" | "clean";
  /// The rejection as the back end worded it, kept verbatim under the
  /// translated sentence.
  message: string;
}

/// The sentence for a failed operation. A refusal for a busy engine is its
/// own case: the call never started, so a refused clean has deleted nothing
/// and can say so. Any other clean failure cannot tell from here how far it
/// got, so it warns that files may already be gone.
function operationErrorKey({ action, message }: OperationError): TranslationKey {
  const busy = message === OPERATION_IN_PROGRESS;
  if (action === "scan") return busy ? "clean.scanBusy" : "clean.scanFailed";
  return busy ? "clean.cleanBusy" : "clean.cleanFailed";
}

/// Whether this mode will destroy this rule's content with no way back. The
/// Recycle Bin rule always is: the deletion mode does not apply to it.
export function isIrreversible(rule: RuleSummary, mode: CleanMode): boolean {
  if (rule.kind === "recycle-bin") return true;
  if (mode === "permanent") return true;
  return mode === "auto" && rule.risk === "low";
}

/// One line of the browser warning banner. A browser with a visible window
/// open behaves like before: some of its cache files will be skipped. One
/// with no window left — Chrome and Edge keep several background processes
/// alive after every window is closed ("Continue running background apps")
/// — is not actually "open" from the user's point of view, so the banner
/// says where to actually quit it from instead of implying a window is
/// still there.
export function browserWarningLine(browser: RunningBrowser, { t, tn }: I18n): string {
  if (browser.has_window) {
    return t("browser.open", { name: browser.name });
  }
  return t("browser.background", {
    name: browser.name,
    processes: tn("browser.processes", browser.processes),
  });
}

/// The three buttons a banner line can carry: `close` asks the windows of a
/// browser that is open on screen to close; `force` terminates one that is
/// still showing a window after that; `quit` terminates one with no window
/// left. Each one goes through its own confirmation first.
type BrowserAction = "close" | "force" | "quit";

/// Identifies one button of the banner: a line can carry two (Close, and
/// Force once a close has left a window behind).
const browserButton = (process: string, action: BrowserAction) => `${process}:${action}`;

/// The buttons of one banner line, in order. A browser the user can see is
/// closed the gentle way first; the forced quit is offered only once that
/// has left a window on screen (`stillOpen`), never in its place.
export function browserActions(browser: RunningBrowser, stillOpen: boolean): BrowserAction[] {
  if (!browser.has_window) return ["quit"];
  return stillOpen ? ["close", "force"] : ["close"];
}

const BROWSER_BUTTON_LABEL = {
  close: "browser.close",
  force: "browser.forceQuit",
  quit: "browser.quit",
} as const satisfies Record<BrowserAction, TranslationKey>;

const BROWSER_CONFIRM = {
  close: "browser.closeConfirm",
  force: "browser.forceQuitConfirm",
  quit: "browser.quitConfirm",
} as const satisfies Record<BrowserAction, TranslationKey>;

function Screen({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <>
      <header className="shrink-0 px-8 pt-7 pb-5">
        <h1 className="screen-title">{t("clean.title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("clean.subtitle")}</p>
      </header>
      {children}
    </>
  );
}

export function CleanPanel({
  sandbox = null,
  session: ownedSession,
  onSessionChange,
  onBusyChange,
  operationDisabled = false,
}: {
  /// Non-null while a sandbox is active: every rule below then describes the
  /// synthetic profile, and a Clean is followed by a verdict read back off its
  /// disk.
  sandbox?: SandboxSummary | null;
  /// The state the parent keeps across screens. Both or neither: given the
  /// pair, the panel owns nothing a trip to Settings could drop. `reportRules`
  /// and `reportGeneratedAt` travel with `report` so "Copy report"/"Copy as
  /// JSON" describe the run just shown, not whatever `results` holds by the
  /// time the button is clicked (cleared right after).
  session?: CleanSession;
  onSessionChange?: React.Dispatch<React.SetStateAction<CleanSession>>;
  /// Tells the application when an engine operation is in flight, so sandbox
  /// transitions cannot swap profiles underneath it.
  onBusyChange?: (busy: boolean) => void;
  /// The profile is changing. Cleanup commands must wait for the new
  /// catalogue, even if the user navigates back while it is still in flight.
  operationDisabled?: boolean;
} = {}) {
  const i18n = useI18n();
  const { language, locale, t, tn, tx, txn, formatBytes, formatCount } = i18n;
  const [rules, setRules] = useState<RuleSummary[]>([]);
  /// The catalogue could not be loaded: the screen has nothing to show but
  /// that. Only `listRules` sets it.
  const [rulesError, setRulesError] = useState<string | null>(null);
  /// An Analyze or a Clean that was refused or failed. Not `rulesError`: the
  /// catalogue is fine, so the list and the selection stay on screen under an
  /// alert of their own. The next Analyze or Clean clears it.
  const [operationError, setOperationError] = useState<OperationError | null>(null);
  /// Always called: the branch below picks between two ready values, it never
  /// skips a hook.
  const ownState = useState<CleanSession>(emptyCleanSession);
  const [session, setSession] =
    ownedSession && onSessionChange ? [ownedSession, onSessionChange] : ownState;
  const { results, report, reportRules, reportGeneratedAt, reportMode } = session;
  const selected = session.selected ?? NOTHING_SELECTED;
  /// Every write to the session goes through this or through `setSession`, so
  /// the panel never keeps a second copy of what the parent owns.
  const patch = (fields: Partial<CleanSession>) =>
    setSession((prev) => ({ ...prev, ...fields }));
  const [verdict, setVerdict] = useState<SandboxVerdict | null>(null);
  /// The verify call failed. Shown inside the verdict card as a line of its
  /// own: it says nothing about the clean, which has already been reported.
  const [verdictError, setVerdictError] = useState<string | null>(null);
  const [mode, setMode] = useState<CleanMode>("auto");
  const [browsers, setBrowsers] = useState<RunningBrowser[]>([]);
  /// The banner button that has been pressed, waiting for the confirmation
  /// next to it. One at a time, like the Clean button.
  const [quitting, setQuitting] = useState<{
    browser: RunningBrowser;
    action: BrowserAction;
  } | null>(null);
  /// The browser being closed or stopped, while the call is in flight.
  const [quitBusy, setQuitBusy] = useState<string | null>(null);
  /// Browsers a gentle close has left with a window on screen: their line
  /// now offers the forced quit too. Dropped as soon as a re-read of the
  /// banner no longer shows them with a window.
  const [stillOpen, setStillOpen] = useState<ReadonlySet<string>>(() => new Set());
  const quitConfirmRef = useRef<HTMLDivElement | null>(null);
  /// The live buttons of the banner, by `browserButton`. A button unmounts
  /// while the confirmation stands in its place, so the element that raised
  /// it is a detached node by the time the focus comes back: what is focused
  /// is the one mounted now, looked up here.
  const quitTriggers = useRef(new Map<string, HTMLButtonElement>());
  /// Where the focus belongs once the confirmation closes: on a button of the
  /// banner (the one that raised it, or the one the outcome calls for next),
  /// or on the Analyze button when the browser is gone and its whole banner
  /// line with it. Read by the effect below, after the render that removed
  /// the confirmation.
  const quitReturn = useRef<{ trigger: string } | "analyze" | null>(null);
  const analyzeRef = useRef<HTMLButtonElement | null>(null);
  /// The rule a path was just excluded from. The analysis goes with the
  /// exclusion, and the pressed button with it: the focus lands on that rule's
  /// checkbox instead of falling back to the top of the page.
  const focusAfterExclusion = useRef<string | null>(null);
  const [busyAction, setBusyAction] = useState<"scan" | "clean" | "exclude" | null>(null);
  /// State takes one render to update. This ref closes the gap between two
  /// clicks, when both would otherwise start commands before the buttons
  /// become disabled.
  const operationPending = useRef(false);
  const activeOperation = useRef<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [historyRevision, setHistoryRevision] = useState(0);
  /// The last `scan-progress` event of the running scan, or null before the
  /// first one arrives. Read only while a scan is pending.
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  /// A ref, not the state: the subscription is made once, and a stale closure
  /// over `busyAction` would let a late event from a finished scan repaint a
  /// hero that is showing results.
  const scanPending = useRef(false);
  /// The last `clean-progress` event of the running clean, or null before the
  /// first one arrives. Read only while a clean is pending.
  const [cleanProgress, setCleanProgress] = useState<CleanProgress | null>(null);
  const cleanPending = useRef(false);
  /// When the live region last spoke, for the scan and the clean walks
  /// respectively: `shouldAnnounce` throttles on this instead of a rule count
  /// that can stay below ten for a whole run.
  const lastScanAnnounce = useRef(0);
  const lastCleanAnnounce = useRef(0);
  /// The progress listeners subscribe once, for the life of the panel: they
  /// read the language through this ref, or a switch made in Settings during
  /// a long walk would leave them announcing in the previous one.
  const i18nRef = useRef(i18n);
  useEffect(() => {
    i18nRef.current = i18n;
  }, [i18n]);
  const [openPaths, setOpenPaths] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  /// When the confirmation appeared (`Date.now()`), for `CONFIRM_ARM_MS`.
  const confirmShownAt = useRef(0);
  /// The age of the analysis when the confirmation opened, as it states it.
  const [confirmAgeMs, setConfirmAgeMs] = useState(0);
  /// Clean was asked for on an analysis past `ANALYSIS_MAX_AGE_MS`: the footer
  /// asks for a new one instead of confirming.
  const [staleNotice, setStaleNotice] = useState(false);
  const staleRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const [ruleFilter, setRuleFilter] = useState<"all" | "selected" | "reclaimable">("all");
  /// Categories the user folded or unfolded by hand, overriding the default
  /// (and, after a scan, the automatic unfold). Cleared by every new scan.
  const [folds, setFolds] = useState<Map<string, boolean>>(new Map());
  const [summary, setSummary] = useState<RulesSummary | null>(null);
  const [sortBySize, setSortBySize] = useState<boolean>(() => readFlag(SORT_KEY));
  const [hintDismissed, setHintDismissed] = useState<boolean>(() => readFlag(HINT_KEY));
  /// What a screen reader is told about the walk. Deliberately not the text on
  /// screen: that one repaints on every rule, which would be hundreds of
  /// interruptions for a scan nobody can hurry.
  const [announcement, setAnnouncement] = useState("");
  const heroTitleId = useId();
  const confirmTitleId = useId();
  const confirmDetailId = useId();
  const confirmAgeId = useId();
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const cleanButtonRef = useRef<HTMLButtonElement | null>(null);
  /// Set when the confirmation is dismissed by the user rather than carried
  /// out: the focus then belongs back on the button that raised it.
  const returnFocus = useRef(false);

  const busy = busyAction !== null || operationDisabled;
  /// Zero until the first event: a bar that starts full would be a lie.
  const scanPercent =
    progress && progress.total > 0 ? (progress.done / progress.total) * 100 : 0;
  const cleanPercent =
    cleanProgress && cleanProgress.total_rules > 0
      ? (cleanProgress.done_rules / cleanProgress.total_rules) * 100
      : 0;
  const stillProgress = prefersReducedMotion();

  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let current = true;
    setRulesError(null);
    listRules()
      .then((loaded) => {
        if (!current) return;
        setRules(loaded);
        // In the sandbox every rule that applies starts checked: the point of
        // the profile is to exercise the whole catalogue against it, and the
        // usual caution behind `default_checked` — irreversible deletions in a
        // profile the user cares about — has no subject here.
        // Only while nothing has been ticked yet: once the session carries a
        // selection it is the user's, and coming back from Settings must not
        // reset it to the defaults.
        setSession((prev) =>
          prev.selected
            ? prev
            : {
                ...prev,
                selected: new Set(
                  loaded
                    .filter((r) => (sandbox ? !r.unavailable_reason : r.default_checked))
                    .map((r) => r.id)
                ),
              }
        );
      })
      .catch((err) => {
        if (current) setRulesError(String(err));
      });
    runningBrowsers()
      .then((loaded) => {
        if (current) setBrowsers(loaded);
      })
      .catch(() => {
        if (current) setBrowsers([]);
      });
    rulesSummary()
      .then((loaded) => {
        if (current) setSummary(loaded);
      })
      .catch(() => {
        if (current) setSummary(null);
      });
    return () => {
      current = false;
    };
  }, [reloadKey, sandbox?.root]);

  /// Subscribed once, for the life of the panel: `scan` emits while it walks,
  /// so the listener has to be in place before the command is invoked.
  useEffect(() => {
    let stop: (() => void) | null = null;
    let gone = false;
    onScanProgress((step) => {
      if (!scanPending.current) return;
      setProgress(step);
      // At most every five seconds, and the last one: enough to know the walk
      // is moving, rare enough to leave room for anything else being read.
      const now = Date.now();
      if (shouldAnnounce(lastScanAnnounce.current, now, step.done, step.total)) {
        lastScanAnnounce.current = now;
        const { tn, formatBytes, formatCount } = i18nRef.current;
        setAnnouncement(
          tn("announce.scanProgress", step.total, {
            done: formatCount(step.done),
            bytes: formatBytes(step.total_bytes),
          })
        );
      }
    })
      .then((unlisten) => {
        // Unmounted while the subscription was still resolving: drop it at
        // once instead of leaving a listener behind.
        if (gone) unlisten();
        else stop = unlisten;
      })
      .catch(() => {
        // No progress feedback, but Analyze itself still works: the hero falls
        // back to the rule count.
      });
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  /// Same contract as the scan subscription above: in place before `clean` is
  /// invoked, because `clean` emits while it deletes.
  useEffect(() => {
    let stop: (() => void) | null = null;
    let gone = false;
    onCleanProgress((step) => {
      if (!cleanPending.current) return;
      setCleanProgress(step);
      // A rule that deletes 59,000 files reports every 500 of them, and
      // `done_rules` never moves in between: gating on time, not on the rule
      // count, is what keeps a single long rule from going silent for its
      // whole run.
      const now = Date.now();
      if (shouldAnnounce(lastCleanAnnounce.current, now, step.done_rules, step.total_rules)) {
        lastCleanAnnounce.current = now;
        const { tn, formatBytes, formatCount } = i18nRef.current;
        setAnnouncement(
          tn("announce.cleanProgress", step.total_rules, {
            done: formatCount(step.done_rules),
            bytes: formatBytes(step.bytes_freed + (step.bytes_recycled ?? 0)),
          })
        );
      }
    })
      .then((unlisten) => {
        if (gone) unlisten();
        else stop = unlisten;
      })
      .catch(() => {
        // No progress feedback, but Clean itself still works: the hero falls
        // back to the rule count.
      });
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  /// The confirmation is the last stop before an irreversible deletion: the
  /// focus goes to it, so what is about to happen is read out, and `Escape`
  /// steps back out of it from anywhere.
  /// The request for a new analysis takes the confirmation's place, and is
  /// focused and dismissed the same way.
  useEffect(() => {
    if (confirming) {
      confirmRef.current?.focus();
      return;
    }
    if (staleNotice) {
      staleRef.current?.focus();
      return;
    }
    if (returnFocus.current) {
      returnFocus.current = false;
      cleanButtonRef.current?.focus();
    }
  }, [confirming, staleNotice]);

  useEffect(() => {
    if (!confirming && !staleNotice) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancelConfirm();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [confirming, staleNotice]);

  function cancelConfirm() {
    returnFocus.current = true;
    setConfirming(false);
    setStaleNotice(false);
  }

  /// Clean on an analysis past `ANALYSIS_MAX_AGE_MS` asks for a new one
  /// instead of opening the confirmation.
  function openConfirm() {
    const now = Date.now();
    if (analysisIsStale(session.analyzedAt, now)) {
      setStaleNotice(true);
      return;
    }
    confirmShownAt.current = now;
    setConfirmAgeMs(now - (session.analyzedAt?.getTime() ?? now));
    setConfirming(true);
  }

  /// A click on Confirm that is the second click of a double-click
  /// (`detail > 1`), or that arrives within `CONFIRM_ARM_MS` of the
  /// confirmation appearing, comes from the gesture that opened it: ignored.
  /// The keyboard path is unaffected: the focus lands on the confirmation
  /// group, two tab stops away from Confirm.
  function onConfirmClick(event: React.MouseEvent<HTMLButtonElement>) {
    if (event.detail > 1 || Date.now() - confirmShownAt.current < CONFIRM_ARM_MS) return;
    void onClean();
  }

  useEffect(() => {
    setConfirming(false);
    setStaleNotice(false);
  }, [results]);

  /// Once the exclusion call is over and the row is enabled again. The
  /// checkbox carries the rule id as its `id` (`RuleCategory`).
  useEffect(() => {
    const ruleId = focusAfterExclusion.current;
    if (busyAction !== null || !ruleId) return;
    focusAfterExclusion.current = null;
    document.getElementById(ruleId)?.focus();
  }, [busyAction]);

  /// The quit confirmation follows the Clean one: focused as it appears so it
  /// is read out, `Escape` steps back out of it, and the focus returns to the
  /// button that raised it — or, when the browser is actually gone and that
  /// button goes with the banner, to the Analyze button, which is always
  /// there. Anything else drops the focus on `<body>`, and a keyboard is then
  /// back at the top of the page.
  useEffect(() => {
    if (quitting) {
      quitConfirmRef.current?.focus();
      return;
    }
    const back = quitReturn.current;
    if (!back) return;
    quitReturn.current = null;
    const target =
      back === "analyze" ? analyzeRef.current : quitTriggers.current.get(back.trigger);
    (target ?? analyzeRef.current)?.focus();
  }, [quitting]);

  useEffect(() => {
    if (!quitting) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancelQuit();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [quitting]);

  function cancelQuit() {
    if (quitting) {
      quitReturn.current = {
        trigger: browserButton(quitting.browser.process, quitting.action),
      };
    }
    setQuitting(null);
  }

  /// Takes a fresh reading of the banner, and forgets the gentle closes that
  /// no longer have a window on screen to force.
  function showBrowsers(loaded: RunningBrowser[]) {
    setBrowsers(loaded);
    setStillOpen((prev) => {
      const open = new Set(loaded.filter((b) => b.has_window).map((b) => b.process));
      const kept = new Set([...prev].filter((process) => open.has(process)));
      return kept.size === prev.size ? prev : kept;
    });
  }

  /// Runs the confirmed banner action, then re-reads the banner before the
  /// confirmation goes away: the line it showed is stale either way, a
  /// browser that refused to go must keep its warning, and the button the
  /// focus moves to next must be on screen by then.
  async function onBrowserAction(browser: RunningBrowser, action: BrowserAction) {
    const { name, process } = browser;
    setQuitBusy(process);
    let next: { trigger: string } | "analyze" = { trigger: browserButton(process, action) };
    try {
      if (action === "close") {
        const outcome = await closeBrowser(process);
        if (outcome === "closed") {
          toast.success(t("browser.closeDone", { name }));
          next = "analyze";
        } else if (outcome === "background") {
          toast.info(t("browser.closeBackground", { name }));
          next = { trigger: browserButton(process, "quit") };
        } else {
          setStillOpen((prev) => new Set(prev).add(process));
          toast.warning(t("browser.closeStillOpen", { name }));
          next = { trigger: browserButton(process, "force") };
        }
      } else {
        const stopped = await quitBrowser(process, action === "force");
        toast.success(
          t("browser.quitDone", {
            name,
            processes: tn("browser.processes", stopped),
          })
        );
        next = "analyze";
      }
    } catch (error) {
      // The one error worth its own sentence: a window appeared between the
      // banner and the click on a background-only browser, and the back end
      // refused rather than take it away from the user.
      toast.error(
        action === "close"
          ? t("browser.closeFailed", { name })
          : String(error) === "browser-has-window"
            ? t("browser.quitHasWindow", { name })
            : t("browser.quitFailed", { name })
      );
    } finally {
      showBrowsers(await runningBrowsers().catch(() => []));
      setQuitBusy(null);
      quitReturn.current = next;
      setQuitting(null);
    }
  }

  /// `ScanProgress`/`CleanProgress` carry the rule's English label straight
  /// from Rust (never localised there — see CLAUDE.md): the front end already
  /// has the rule's summary loaded, so it looks the French label up by id
  /// instead, falling back to the event's own label for an id it does not
  /// recognise (there should be none).
  const progressLabel = (ruleId: string, fallback: string): string => {
    const rule = rules.find((r) => r.id === ruleId);
    return rule ? ruleLabel(rule, language) : fallback;
  };

  /// What the hero says while a scan runs. `rule_id`/`label` name the rule
  /// that has just *finished*, which on a full Recycle Bin left the counter
  /// reading "84 / 85 · AMD" for four minutes while the bin was the one
  /// holding everything up. When the back end says what is still in flight,
  /// that is what gets named instead.
  function scanProgressLine(step: ScanProgress) {
    const counter = (
      <span className="font-mono tnum">
        {formatCount(step.done)} / {formatCount(step.total)}
      </span>
    );
    const running = step.running ?? [];
    if (running.length > 0 && step.done < step.total) {
      return tx("clean.progressRunning", {
        counter,
        labels: running.map((r) => progressLabel(r.rule_id, r.label)).join(", "),
      });
    }
    return tx("clean.progressAnalyzing", {
      counter,
      label: progressLabel(step.rule_id, step.label),
    });
  }

  const resultById = useMemo(
    () => new Map((results ?? []).map((result) => [result.rule_id, result])),
    [results],
  );
  const searching = query.trim().length > 0 || ruleFilter !== "all";
  const grouped = useMemo(() => {
    const visible = filterRules(rules, query).filter((rule) =>
      ruleFilter === "selected"
        ? selected.has(rule.id)
        : ruleFilter === "reclaimable"
          ? (resultById.get(rule.id)?.total_bytes ?? 0) > 0
          : true,
    );
    const base = groupByCategory(visible);
    return sortBySize ? sortGrouped(base, results) : base;
  }, [rules, query, ruleFilter, selected, resultById, sortBySize, results]);
  /// Analyze measures every rule that applies to this machine — walking a
  /// directory reads it, it never touches it — so an unchecked rule can still
  /// tell the user what checking it would free.
  const availableRules = useMemo(
    () => rules.filter((r) => !r.unavailable_reason),
    [rules]
  );
  /// The checkbox decides what Clean deletes, and nothing else. The hero total,
  /// the gauge and the Clean label answer "what will Clean free": the checked
  /// rules that were measured.
  const checkedResults = useMemo(
    () => (results ?? []).filter((r) => selected.has(r.rule_id)),
    [results, selected]
  );
  const totals = useSelectionTotals(results, selected);
  const total = totals.total;
  const uncheckedTotal = totals.unchecked;
  const cleanIds = useMemo(() => checkedResults.map((r) => r.rule_id), [checkedResults]);
  const recycleBinChecked = useMemo(
    () => rules.some((r) => r.kind === "recycle-bin" && selected.has(r.id)),
    [rules, selected]
  );
  /// The rules Clean is about to delete that the current mode will destroy
  /// with no way back.
  const irreversibleRules = useMemo(
    () => rules.filter((r) => cleanIds.includes(r.id) && isIrreversible(r, mode)),
    [rules, cleanIds, mode]
  );

  /// Toggling changes what Clean will delete, not what has been measured: the
  /// results stand until the next Analyze. A confirmation raised on the old
  /// total no longer describes the new one, so it steps back.
  function toggleRule(id: string) {
    // The list is disabled while an operation runs; this is the backstop.
    if (operationPending.current || operationDisabled) return;
    setSession((prev) => {
      const next = new Set(prev.selected ?? NOTHING_SELECTED);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { ...prev, selected: next };
    });
    setConfirming(false);
  }

  async function excludePath(ruleId: string, index: number, scope: ExclusionScope, global = false) {
    // The index means something only against the list the back end recorded
    // at the last Analyze. While a scan runs that list is about to be
    // rewritten, so the same number could name another file: refused, like
    // any other call made while an operation is pending.
    if (operationPending.current || operationDisabled) return;
    // Held for the call itself too, so Analyze or Clean cannot start until
    // the exclusion is on disk: a Clean that loaded the store a moment
    // earlier would delete the very file being excluded.
    operationPending.current = true;
    setBusyAction("exclude");
    onBusyChange?.(true);
    // A confirmation raised on the old total no longer describes what Clean
    // would do. Closed now, not on success: its Confirm button must not stay
    // reachable while the call is in flight.
    setConfirming(false);
    setAnnouncement(t("clean.excluding"));
    try {
      const added = await addExclusion(ruleId, index, scope, resultById.get(ruleId)?.scan_id, global);
      patch({ results: null, analyzedAt: null });
      setOpenPaths(new Set());
      focusAfterExclusion.current = ruleId;
      toast.success(t("exclusions.added", { pattern: added.pattern }));
    } catch (err) {
      // The rule-root refusal is a stable code rather than a sentence,
      // because it is advice to the user and has to be said in their language.
      toastError(err, t, "exclusions.addFailed");
    } finally {
      operationPending.current = false;
      setBusyAction(null);
      onBusyChange?.(false);
    }
  }

  function selectPreset(preset: "recommended" | "low" | "none") {
    if (operationPending.current || operationDisabled) return;
    const next = availableRules.filter((rule) =>
      rule.kind === "files" && (
        preset === "recommended" ? rule.default_checked : preset === "low" && rule.risk === "low"
      ),
    );
    patch({ selected: new Set(next.map((rule) => rule.id)) });
    setConfirming(false);
  }

  function selectCategory(catRules: RuleSummary[]) {
    if (operationPending.current || operationDisabled) return;
    const eligible = catRules.filter((rule) => !rule.unavailable_reason);
    const allSelected = eligible.every((rule) => selected.has(rule.id));
    setSession((prev) => {
      const next = new Set(prev.selected ?? NOTHING_SELECTED);
      for (const rule of eligible) {
        if (allSelected) next.delete(rule.id);
        else next.add(rule.id);
      }
      return { ...prev, selected: next };
    });
    setConfirming(false);
  }

  function togglePaths(id: string) {
    setOpenPaths((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /// The rule rows are memoised (`RuleCategory`), so a progress event does not
  /// repaint every row and its open path list. They get callbacks that keep
  /// their identity across renders and run the handler of the latest one.
  const rowHandlers = useRef({ toggleRule, togglePaths, excludePath });
  useEffect(() => {
    rowHandlers.current = { toggleRule, togglePaths, excludePath };
  });
  const onToggleRule = useCallback((id: string) => rowHandlers.current.toggleRule(id), []);
  const onTogglePaths = useCallback((id: string) => rowHandlers.current.togglePaths(id), []);
  const onExclude = useCallback(
    (ruleId: string, index: number, scope: ExclusionScope, global: boolean) =>
      void rowHandlers.current.excludePath(ruleId, index, scope, global),
    [],
  );

  /// A search reaches into a folded category: a match the user cannot see
  /// would make the search field lie. Once a scan has run, the categories that
  /// hold reclaimable bytes open themselves and the empty ones step aside —
  /// biggest wins first, without the user hunting for them.
  function isOpen(category: string, catBytes: number): boolean {
    if (searching) return true;
    const manual = folds.get(category);
    if (manual !== undefined) return manual;
    if (results) return catBytes > 0;
    return !COLLAPSED_BY_DEFAULT.includes(category);
  }

  function toggleCategory(category: string, open: boolean) {
    setFolds((prev) => new Map(prev).set(category, !open));
  }

  function toggleSortBySize() {
    setSortBySize((prev) => {
      writeFlag(SORT_KEY, !prev);
      return !prev;
    });
  }

  function dismissHint() {
    writeFlag(HINT_KEY, true);
    setHintDismissed(true);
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

  async function onScan() {
    if (operationPending.current || operationDisabled) return;
    operationPending.current = true;
    setBusyAction("scan");
    const operationId = crypto.randomUUID();
    activeOperation.current = operationId;
    setCancelling(false);
    onBusyChange?.(true);
    patch({ report: null, results: null, analyzedAt: null });
    setOperationError(null);
    setVerdict(null);
    setVerdictError(null);
    setConfirming(false);
    setStaleNotice(false);
    setProgress(null);
    setAnnouncement(t("announce.analyzing"));
    lastScanAnnounce.current = 0;
    scanPending.current = true;
    // A new scan re-decides which categories are worth showing: the previous
    // hand folds no longer describe these results.
    setFolds(new Map());
    // The browser warning was last measured at load: the user may have
    // closed (or opened) a browser since, so Analyze re-checks it too.
    runningBrowsers()
      .then(showBrowsers)
      .catch(() => showBrowsers([]));
    try {
      const measured = await scan(availableRules.map((r) => r.id), operationId);
      patch({ results: measured, analyzedAt: new Date() });
      const checked = measured.filter((r) => selected.has(r.rule_id));
      const summary = measured.length ? await scanSelection(measured[0].scan_id, checked.map((r) => r.rule_id)) : { total_bytes: 0 };
      setAnnouncement(
        tn("announce.scanDone", checked.length, {
          bytes: formatBytes(summary.total_bytes),
        })
      );
    } catch (err) {
      if (String(err).includes("operation-cancelled")) {
        setAnnouncement(t("operation.cancelledScan"));
        // The hero just falls back to "—": without this the screen gives no
        // sign that the stop it was asked for happened.
        toast.info(t("operation.cancelledScan"));
      } else {
        // Inline, under the list and the selection, rather than the
        // rules-error screen: the catalogue is fine. The previous results were
        // dropped when this scan started (the back end invalidates them too).
        setOperationError({ action: "scan", message: String(err) });
        // "Analyzing…" is no longer true; the alert speaks for itself.
        setAnnouncement("");
      }
    } finally {
      activeOperation.current = null;
      setCancelling(false);
      scanPending.current = false;
      operationPending.current = false;
      setBusyAction(null);
      onBusyChange?.(false);
    }
  }

  async function onClean() {
    if (operationPending.current || operationDisabled || !totals.ready) return;
    // Checked again now: a confirmation left open across the threshold no
    // longer describes what the engine would delete.
    if (analysisIsStale(session.analyzedAt, Date.now())) {
      setConfirming(false);
      setStaleNotice(true);
      return;
    }
    operationPending.current = true;
    setConfirming(false);
    setBusyAction("clean");
    const operationId = crypto.randomUUID();
    const startedAt = new Date();
    activeOperation.current = operationId;
    setCancelling(false);
    onBusyChange?.(true);
    setOperationError(null);
    setVerdict(null);
    setVerdictError(null);
    setCleanProgress(null);
    setAnnouncement(t("announce.cleaning"));
    lastCleanAnnounce.current = 0;
    cleanPending.current = true;
    // What was cleaned, captured before `results` is dropped: the verdict is
    // scoped to these rules, so it must be the list Clean was actually given.
    const cleaned = cleanIds;
    // Same reason: the report's per-rule breakdown reads off this Analyze
    // snapshot, not `results`, which is about to be cleared below.
    const cleanedResultsSnapshot = checkedResults;
    try {
      const done = await clean(cleaned, mode, results?.[0]?.scan_id, operationId);
      const completedAt = new Date();
      if (!recordCleanHistory(done, mode, startedAt, completedAt, !!sandbox, done.cancelled ? "cancelled" : "completed")) toast.error(t("history.storageFailed"));
      setHistoryRevision((value) => value + 1);
      patch({
        report: done,
        reportRules: cleanedResultsSnapshot,
        reportGeneratedAt: completedAt,
        reportMode: mode,
        results: null,
      });
      const processedBytes = done.freed_bytes + (done.recycled_bytes ?? 0);
      setAnnouncement(
        done.cancelled ? t("operation.cancelledClean") : tn("announce.cleanDone", done.deleted, {
          bytes: formatBytes(processedBytes),
        })
      );
      // "Cleaned: 0 B processed" would congratulate the user on nothing. A
      // cancelled clean gets its own toast: its report sits below the rule
      // list, out of view.
      if (done.cancelled) {
        toast.info(t("operation.cancelledClean"));
      } else {
        toast.success(
          done.deleted === 0 && processedBytes === 0
            ? t("toast.nothingCleaned")
            : t("toast.cleaned", { bytes: formatBytes(processedBytes) }),
        );
      }
      // The whole point of the sandbox: read the disk back against what it
      // promised, instead of trusting the report the cleaner just wrote. In
      // its own try: a verify that fails says nothing about the clean that
      // succeeded, and must not replace the report with an error screen.
      if (sandbox) {
        try {
          setVerdict(await sandboxVerify(cleaned));
        } catch (err) {
          setVerdictError(String(err));
        }
      }
    } catch (err) {
      patch({ results: null, analyzedAt: null });
      if (String(err).includes("stale-analysis")) {
        toast.error(t("analysis.stale"));
      } else {
        // No report to show, and no way to tell from here how far the clean
        // got: the alert says files may already be gone, and a new Analyze is
        // required before the next Clean.
        setOperationError({ action: "clean", message: String(err) });
        setAnnouncement("");
      }
    } finally {
      activeOperation.current = null;
      setCancelling(false);
      cleanPending.current = false;
      operationPending.current = false;
      setBusyAction(null);
      onBusyChange?.(false);
    }
  }

  /// Same clipboard mechanism as "Copy link" in Settings (`navigator.clipboard
  /// .writeText`, a success toast, and a failure toast instead of a thrown
  /// error): no clipboard permission just means the text stays on screen.
  async function copyToClipboard(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("report.copied"));
    } catch {
      toast.error(t("report.copyFailed"));
    }
  }

  function onCopyReport() {
    if (!report || !reportGeneratedAt || !reportMode) return;
    const data = buildReportData(
      rules,
      reportRules,
      report,
      reportMode,
      whatsNew.version,
      reportGeneratedAt
    );
    void copyToClipboard(buildReportText(data, i18n));
  }

  function onCopyReportJson() {
    if (!report || !reportGeneratedAt || !reportMode) return;
    const data = buildReportData(
      rules,
      reportRules,
      report,
      reportMode,
      whatsNew.version,
      reportGeneratedAt
    );
    void copyToClipboard(JSON.stringify(buildReportJson(data), null, 2));
  }

  if (rulesError) {
    return (
      <Screen>
        <div className="min-h-0 flex-1 overflow-auto px-8 pb-8">
          <div
            data-testid="rules-error"
            /// The screen has nothing else on it: the failure is the content,
            /// and it interrupts.
            role="alert"
            className="flex max-w-xl flex-col items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/8 p-5"
          >
            <p className="font-medium">{t("clean.rulesError")}</p>
            <p className="font-mono text-xs text-muted-foreground">{rulesError}</p>
            <Button
              variant="outline"
              onClick={() => {
                patch({ results: null, report: null });
                setReloadKey((k) => k + 1);
              }}
            >
              {t("common.retry")}
            </Button>
          </div>
        </div>
      </Screen>
    );
  }

  return (
    <Screen>
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-auto px-8 pb-8">
        {!hintDismissed && (
          <div
            data-testid="first-launch-hint"
            className="flex items-center gap-2.5 rounded-lg border bg-card px-4 py-2.5 text-sm text-muted-foreground"
          >
            <Info className="size-4 shrink-0 text-muted-foreground" />
            <p className="min-w-0 flex-1">{t("clean.hint")}</p>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 cursor-pointer"
              onClick={dismissHint}
            >
              {t("clean.hintDismiss")}
            </Button>
          </div>
        )}

        {browsers.length > 0 && (
          <div
            data-testid="browser-warning"
            className="flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/12 px-4 py-3 text-sm text-warning-foreground"
          >
            <TriangleAlert className="mt-px size-4 shrink-0 text-warning" />
            <div className="flex min-w-0 flex-col gap-1">
              {browsers.map((browser) => (
                <div key={browser.process} className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <p className="min-w-0">{browserWarningLine(browser, i18n)}</p>
                  {quitting?.browser.process === browser.process ? (
                    <div
                      data-testid="confirm-quit"
                      ref={quitConfirmRef}
                      tabIndex={-1}
                      /* A live region, not a plain group: the sentence
                         appears in place of the buttons, and a screen reader
                         announces it as it is inserted as well as when the
                         focus lands here. */
                      role="status"
                      aria-label={t(BROWSER_BUTTON_LABEL[quitting.action], { name: browser.name })}
                      className="flex flex-wrap items-center gap-2 outline-none focus-visible:ring-3 focus-visible:ring-ring"
                    >
                      <p className="text-xs">
                        {t(BROWSER_CONFIRM[quitting.action], { name: browser.name })}
                      </p>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={cancelQuit}
                        disabled={quitBusy !== null}
                      >
                        {t("common.cancel")}
                      </Button>
                      <Button
                        size="sm"
                        /* Closing the windows is what their own × does; only
                           the two forced stops are drawn as destructive. */
                        variant={quitting.action === "close" ? "default" : "destructive"}
                        onClick={() => onBrowserAction(browser, quitting.action)}
                        disabled={quitBusy !== null}
                      >
                        {quitBusy === browser.process && (
                          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                        )}
                        {quitBusy === browser.process && quitting.action === "close"
                          ? t("browser.closing", { name: browser.name })
                          : t(BROWSER_BUTTON_LABEL[quitting.action], { name: browser.name })}
                      </Button>
                    </div>
                  ) : (
                    browserActions(browser, stillOpen.has(browser.process)).map((action) => (
                      <Button
                        key={action}
                        size="sm"
                        variant="outline"
                        className={cn(
                          action === "force" &&
                            "border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive"
                        )}
                        ref={(element) => {
                          const key = browserButton(browser.process, action);
                          if (element) quitTriggers.current.set(key, element);
                          else quitTriggers.current.delete(key);
                        }}
                        onClick={() => setQuitting({ browser, action })}
                        disabled={quitBusy !== null}
                      >
                        {t(BROWSER_BUTTON_LABEL[action], { name: browser.name })}
                      </Button>
                    ))
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* One live region for the whole screen, off to the side of the
            painting: the visible progress text repaints on every rule, and
            making that one live would read the same sentence hundreds of
            times. */}
        <p
          data-testid="scan-announcement"
          className="sr-only"
          role="status"
          aria-live="polite"
        >
          {announcement}
        </p>

        <section
          aria-labelledby={heroTitleId}
          className="flex flex-col gap-5 rounded-xl border bg-card p-5 shadow-sm"
        >
          <div className="flex flex-wrap items-start justify-between gap-6">
            <div className="min-w-0">
              {/* Names the section without becoming a heading: the h2 level
                  belongs to the rule categories, and an extra one here would
                  put "Reclaimable" in the document outline above them. */}
              <p id={heroTitleId} className="eyebrow text-muted-foreground">
                {t(busyAction === "clean" ? "clean.freed" : "clean.reclaimable")}
              </p>
              {busyAction === "clean" ? (
                // What the clean has actually freed so far. A Recycle Bin
                // holding tens of thousands of files is minutes of work: the
                // number ticks up instead of standing at an em dash.
                <>
                  <p
                    data-testid="clean-progress-bytes"
                    className="mt-1.5 font-mono tnum text-[2rem] leading-none font-semibold"
                  >
                    {formatBytes((cleanProgress?.bytes_freed ?? 0) + (cleanProgress?.bytes_recycled ?? 0))}
                  </p>
                  <p
                    data-testid="clean-progress-files"
                    className="mt-1.5 text-sm text-muted-foreground"
                  >
                    {txn("clean.filesDeleted", cleanProgress?.files_deleted ?? 0, {
                      count: (
                        <span className="font-mono tnum">
                          {formatCount(cleanProgress?.files_deleted ?? 0)}
                        </span>
                      ),
                    })}
                  </p>
                </>
              ) : busyAction === "scan" ? (
                // What has been measured so far, ticking up as the walk
                // progresses instead of an em dash held for thirty seconds.
                <p
                  data-testid="scan-progress-bytes"
                  className="mt-1.5 font-mono tnum text-[2rem] leading-none font-semibold"
                >
                  {formatBytes(progress?.total_bytes ?? 0)}
                </p>
              ) : results ? (
                <>
                  <p
                    data-testid="total-bytes"
                    className="mt-1.5 font-mono tnum text-[2rem] leading-none font-semibold"
                  >
                    {totals.ready ? formatBytes(total) : "…"}
                  </p>
                  {uncheckedTotal > 0 && (
                    <p
                      data-testid="unchecked-bytes"
                      className="mt-1.5 text-sm text-muted-foreground"
                    >
                      {tx("clean.moreUnchecked", {
                        bytes: (
                          <span className="font-mono tnum">
                            {formatBytes(uncheckedTotal)}
                          </span>
                        ),
                      })}
                    </p>
                  )}
                  {session.analyzedAt && (
                    <p className="mt-1.5 text-xs text-muted-foreground">
                      {t("clean.scanTime", {
                        time: session.analyzedAt.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }),
                      })}
                    </p>
                  )}
                </>
              ) : (
                <p className="mt-1.5 text-[2rem] leading-none font-normal text-muted-foreground">
                  —
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-4">
              {/* A real label: clicking the words toggles the box, and they
                  are its one accessible name — base-ui points the checkbox at
                  a wrapping <label> through `aria-labelledby`. */}
              <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground has-disabled:cursor-default">
                <Checkbox
                  data-testid="sort-by-size"
                  checked={sortBySize}
                  disabled={!results}
                  onCheckedChange={toggleSortBySize}
                />
                {t("clean.sortBySize")}
              </label>
              <Button
                size="lg"
                ref={analyzeRef}
                onClick={onScan}
                aria-busy={busyAction === "scan"}
                disabled={busy || availableRules.length === 0}
              >
                {busyAction === "scan" ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    {t("clean.analyzing")}
                  </>
                ) : (
                  t("clean.analyze")
                )}
              </Button>
            </div>
          </div>
          {(busyAction === "scan" || busyAction === "clean") && <Button variant="outline" disabled={cancelling} onClick={() => void requestCancel()}>{t(cancelling ? "operation.cancelling" : "operation.cancel")}</Button>}
          {totals.error && <p role="alert">{t("analysis.stale")}</p>}
          {busyAction === "exclude" ? (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              {t("clean.excluding")}
            </p>
          ) : busyAction ? (
            <div data-testid="hero-status" className="flex flex-col gap-2.5">
              {/* No value before the first event: the total is not known yet. */}
              <div
                role="progressbar"
                aria-label={t(busyAction === "clean" ? "clean.cleaning" : "clean.analyzing")}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={
                  (busyAction === "clean" ? cleanProgress : progress)
                    ? Math.round(busyAction === "clean" ? cleanPercent : scanPercent)
                    : undefined
                }
                className="h-2.5 w-full overflow-hidden rounded-[5px] bg-muted"
              >
                <div
                  data-testid={
                    busyAction === "clean" ? "clean-progress-bar" : "scan-progress-bar"
                  }
                  className="h-full rounded-[5px]"
                  style={{
                    width: `${busyAction === "clean" ? cleanPercent : scanPercent}%`,
                    background: "var(--primary)",
                    transition: stillProgress ? "none" : "width 200ms linear",
                  }}
                />
              </div>
              <p className="text-sm text-muted-foreground">
                {busyAction === "clean" ? (
                  cleanProgress ? (
                    <span data-testid="clean-progress">
                      {tx("clean.progressCleaning", {
                        counter: (
                          <span className="font-mono tnum">
                            {formatCount(cleanProgress.done_rules)} /{" "}
                            {formatCount(cleanProgress.total_rules)}
                          </span>
                        ),
                        label: progressLabel(cleanProgress.rule_id, cleanProgress.label),
                      })}
                    </span>
                  ) : (
                    // Between the click and the first event: the recycle bin
                    // goes first, and nothing has been deleted yet.
                    tn("clean.cleaningRules", cleanIds.length)
                  )
                ) : progress ? (
                  <span data-testid="scan-progress">{scanProgressLine(progress)}</span>
                ) : (
                  // Between the click and the first event: the total is only
                  // known once Rust has counted the rules it was sent.
                  tn("clean.analyzingRules", availableRules.length)
                )}
              </p>
            </div>
          ) : results ? (
            <ReclaimGauge rules={rules} results={checkedResults.map((r) => ({ ...r, total_bytes: totals.byRule[r.rule_id] ?? 0 }))} />
          ) : (
            <p className="text-sm text-muted-foreground">{t("clean.empty")}</p>
          )}
        </section>

        {operationError && (
          <div
            data-testid="operation-error"
            /// Inserted where the progress just was, in answer to the click:
            /// it interrupts, like the rules error, but leaves the screen to
            /// the list and the selection. No "previous results" line: the
            /// previous results were dropped when the operation started.
            role="alert"
            className="flex flex-col items-start gap-1.5 rounded-lg border border-destructive/40 bg-destructive/8 p-5"
          >
            <p className="font-medium">{t(operationErrorKey(operationError))}</p>
            <p className="font-mono text-xs text-muted-foreground">{operationError.message}</p>
          </div>
        )}

        <section className="flex flex-col gap-3" aria-label={t("clean.selection")}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">{t("clean.selection")}</h2>
            <p data-testid="selection-count" className="text-xs text-muted-foreground">
              {tn("clean.selectedCount", selected.size)}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => selectPreset("recommended")}>
              <ShieldCheck className="size-4 text-primary" aria-hidden="true" />
              {t("clean.recommended")}
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => selectPreset("low")}>
              {t("clean.lowRisk")}
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => selectPreset("none")}>
              {t("clean.clearSelection")}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{t("clean.selectionHelp")}</p>
        </section>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-48 flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" aria-hidden="true" />
              <input
                data-testid="rule-search"
                type="search"
                aria-label={t("clean.search")}
                placeholder={t("clean.search")}
                className="h-9 w-full rounded-md border bg-card pr-3 pl-9 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <select
              aria-label={t("clean.filter")}
              value={ruleFilter}
              onChange={(event) => setRuleFilter(event.target.value as typeof ruleFilter)}
              className="h-9 rounded-md border bg-card px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
            >
              <option value="all">{t("clean.filter.all")}</option>
              <option value="selected">{t("clean.filter.selected")}</option>
              <option value="reclaimable" disabled={!results}>{t("clean.filter.reclaimable")}</option>
            </select>
            {searching && (
              <Button variant="ghost" size="sm" onClick={() => { setQuery(""); setRuleFilter("all"); }}>
                {t("common.resetFilters")}
              </Button>
            )}
          </div>
          <p className="px-1 text-xs text-muted-foreground" role="status">
            {tn("clean.visibleCount", rules.length, {
              visible: formatCount(grouped.reduce((sum, [, group]) => sum + group.length, 0)),
            })}
          </p>
          {summary && (
            <p data-testid="rules-summary" className="px-1 text-xs text-muted-foreground">
              {tx("clean.summary", {
                native: txn("clean.summaryNative", summary.native, {
                  count: <span className="font-mono tnum">{formatCount(summary.native)}</span>,
                }),
                detected: txn("clean.summaryDetected", summary.winapp2_detected, {
                  count: (
                    <span className="font-mono tnum">
                      {formatCount(summary.winapp2_detected)}
                    </span>
                  ),
                }),
                retained: txn("clean.summaryRetained", summary.winapp2_retained, {
                  count: (
                    <span className="font-mono tnum">
                      {formatCount(summary.winapp2_retained)}
                    </span>
                  ),
                }),
                dropped: txn("clean.summaryDropped", summary.winapp2_dropped, {
                  count: (
                    <span className="font-mono tnum">
                      {formatCount(summary.winapp2_dropped)}
                    </span>
                  ),
                }),
              })}
            </p>
          )}
        </div>

        <SavedSelections rules={rules} selected={selected} sandbox={!!sandbox} disabled={busy} onApply={(ids) => {
          if (operationPending.current || operationDisabled) return;
          patch({ selected: ids }); setConfirming(false);
        }} />

        {searching && grouped.length === 0 && (
          <p data-testid="search-empty" className="px-1 text-sm text-muted-foreground">
            {t("clean.searchEmpty")}
          </p>
        )}

        <div
          data-testid="rule-list"
          /// The pointer is kept off by the class; the keyboard by `disabled`
          /// on every control below. `aria-busy` tells a screen reader the
          /// list is being rewritten rather than simply greyed out.
          aria-busy={busy}
          className={cn(
            "flex flex-col gap-6",
            busy && "pointer-events-none opacity-60"
          )}
        >
        {grouped.map(([category, catRules]) => {
          const catBytes = catRules.reduce((sum, rule) => sum + (resultById.get(rule.id)?.total_bytes ?? 0), 0);
          const open = isOpen(category, catBytes);
          return (
            <RuleCategory
              key={category}
              category={category}
              rules={catRules}
              results={results}
              resultById={resultById}
              catBytes={catBytes}
              open={open}
              selected={selected}
              openPaths={openPaths}
              onToggleCategory={() => toggleCategory(category, open)}
              onToggleRule={onToggleRule}
              onTogglePaths={onTogglePaths}
              onExclude={onExclude}
              disabled={busy}
              onSelectCategory={() => selectCategory(catRules)}
            />
          );
        })}
        </div>

        <CleaningHistory sandbox={!!sandbox} revision={historyRevision} disabled={busy} />

        {verdict && <SandboxVerdictCard verdict={verdict} partial={report?.cancelled} />}

        {verdictError && (
          <section
            data-testid="sandbox-verdict-error"
            role="status"
            className="rounded-lg border border-warning/40 bg-warning/12 p-5 text-sm"
          >
            <h2 className="eyebrow text-muted-foreground">{t("verdict.title")}</h2>
            <p className="mt-2">{t("verdict.unreadable")}</p>
            <p className="mt-1 font-mono text-xs text-muted-foreground">
              {verdictError}
            </p>
          </section>
        )}

        {report && <CleanReportCard report={report} onCopyReport={onCopyReport} onCopyReportJson={onCopyReportJson} />}
      </div>

      <footer className="flex shrink-0 flex-wrap items-center gap-3 border-t bg-card px-5 py-3.5 sm:px-8">
        {confirming ? (
          <>
            <div
              data-testid="confirm-clean"
              ref={confirmRef}
              /// Focused as it appears: the last chance to step back is worth
              /// nothing if it is read out only to whoever happens to look at
              /// the bottom bar. `Escape` and Cancel both send the focus back.
              tabIndex={-1}
              role="group"
              aria-labelledby={confirmTitleId}
              aria-describedby={`${confirmDetailId} ${confirmAgeId}`}
              className="min-w-0 flex-1 outline-none focus-visible:ring-3 focus-visible:ring-ring"
            >
              <p id={confirmTitleId} className="text-sm font-medium">
                {tx("confirm.title", {
                  bytes: <span className="font-mono tnum">{totals.ready ? formatBytes(total) : "…"}</span>,
                  mode: t(MODE_LABEL[mode]),
                })}
              </p>
              <p id={confirmDetailId} className="mt-0.5 text-xs text-muted-foreground">
                {irreversibleRules.length > 0
                  ? t("confirm.irreversible", {
                      rules: irreversibleRules.map((r) => ruleLabel(r, language)).join(", "),
                    })
                  : t("confirm.reversible")}
              </p>
              <p id={confirmAgeId} data-testid="confirm-age" className="mt-0.5 text-xs text-muted-foreground">
                {confirmAgeMs < 60_000
                  ? t("confirm.ageNow")
                  : tn("confirm.age", Math.floor(confirmAgeMs / 60_000))}
              </p>
            </div>
            <Button variant="outline" onClick={cancelConfirm}>
              {t("common.cancel")}
            </Button>
            <Button size="lg" variant="destructive" onClick={onConfirmClick} disabled={busy}>
              {t("confirm.confirm")}
            </Button>
          </>
        ) : staleNotice ? (
          <>
            <div
              data-testid="stale-analysis"
              ref={staleRef}
              tabIndex={-1}
              role="alert"
              className="min-w-0 flex-1 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
            >
              {t("clean.staleAnalysis")}
            </div>
            <Button variant="outline" onClick={cancelConfirm}>
              {t("common.cancel")}
            </Button>
            <Button size="lg" onClick={onScan} disabled={busy || availableRules.length === 0}>
              {t("clean.analyze")}
            </Button>
          </>
        ) : (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <select
                id="clean-mode"
                aria-label={t("mode.label")}
                className="h-8 shrink-0 rounded-md border bg-card px-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
                value={mode}
                disabled={busy}
                onChange={(e) => setMode(e.target.value as CleanMode)}
              >
                <option value="auto">{t("mode.auto")}</option>
                <option value="trash">{t("mode.trash")}</option>
                <option value="permanent">{t("mode.permanent")}</option>
              </select>
              <p data-testid="mode-help" className="min-w-0 text-xs text-muted-foreground">
                {recycleBinChecked ? (
                  <span data-testid="recycle-order-note">{t("mode.recycleFirst")}</span>
                ) : (
                  t(MODE_HELP[mode])
                )}{" "}
                <span data-testid="empty-dirs-note">{t("mode.emptyDirs")}</span>
              </p>
            </div>
            <Button
              size="lg"
              variant="destructive"
              ref={cleanButtonRef}
              onClick={openConfirm}
              aria-busy={busyAction === "clean"}
              disabled={busy || !results || !totals.ready || cleanIds.length === 0}
            >
              {busyAction === "clean" ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t("clean.cleaning")}
                </>
              ) : (
                <>
                  {t("clean.clean")}
                  {/* Collapsed between flex items, so invisible; it keeps the
                      label and the figure two words in the accessible name
                      ("Clean 2 KB", not "Clean2 KB"). */}
                  {results && total > 0 && " "}
                  {results && total > 0 && (
                    <span className="font-mono tnum">{totals.ready ? formatBytes(total) : "…"}</span>
                  )}
                </>
              )}
            </Button>
          </>
        )}
      </footer>
    </Screen>
  );
}
