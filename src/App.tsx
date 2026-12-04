import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { toast } from "sonner";
import { Toaster } from "@/components/ui/sonner";
import { AppShell, type Screen } from "@/components/AppShell";
import { CleanPanel, emptyCleanSession, type CleanSession } from "@/components/CleanPanel";
import { SettingsPanel } from "@/components/SettingsPanel";
import { SpacePanel } from "@/components/SpacePanel";
import { StartupPanel } from "@/components/StartupPanel";
import whatsNew from "@/generated/whats-new.json";
import { I18nProvider, useI18n } from "@/i18n";
import {
  checkForUpdates,
  onCloseBlocked,
  sandboxEnter,
  sandboxLeave,
  sandboxStatus,
  type SandboxSummary,
  type UpdateCheck,
} from "@/lib/api";
import { toastError } from "@/lib/errors";
import { markSeen, readLastSeen, shouldAnnounce } from "@/lib/whats-new";
import {
  autoCheckAnswered,
  markNotified,
  readAutoCheck,
  readLastNotified,
  shouldNotify,
  takeFailedUpdate,
  writeAutoCheck,
} from "@/lib/updates";
import { initialDark, THEME_KEY } from "@/lib/theme";

/// The title bar is drawn by Windows, not by the WebView: the `dark` class
/// does not reach it, only the Tauri window theme switches it.
function syncWindowTheme(dark: boolean) {
  try {
    void getCurrentWindow()
      .setTheme(dark ? "dark" : "light")
      .catch(() => {});
  } catch {
    // Outside Tauri (tests, browser): the CSS class is enough.
  }
}

export default function App() {
  return (
    <I18nProvider>
      <AppBody />
    </I18nProvider>
  );
}

function AppBody() {
  const { t } = useI18n();
  const [screen, setScreen] = useState<Screen>("clean");
  const [dark, setDark] = useState(initialDark);
  /// The active sandbox, or null when the engine runs against the real
  /// profile. Owned here because three screens read it: the banner, Settings
  /// and Startup — and the Cleanup screen has to remount when it changes,
  /// because the whole rule catalogue changes with it.
  const [sandbox, setSandbox] = useState<SandboxSummary | null>(null);
  /// Creating the sandbox writes a few hundred files and leaving it removes
  /// them: both take long enough for a second click to land.
  const [sandboxBusy, setSandboxBusy] = useState(false);
  /// Scan and Clean continue while another screen is visible. The profile may
  /// not change beneath either operation.
  const [cleanBusy, setCleanBusy] = useState(false);
  const [spaceBusy, setSpaceBusy] = useState(false);
  const [startupBusy, setStartupBusy] = useState(false);
  const [exclusionBusy, setExclusionBusy] = useState(false);
  const [startupVisited, setStartupVisited] = useState(false);
  /// A newer release the startup check found: Settings opens on it, with its
  /// Install button, instead of asking the user to check again.
  const [launchUpdate, setLaunchUpdate] = useState<UpdateCheck | null>(null);
  const engineBusy = cleanBusy || spaceBusy || startupBusy || exclusionBusy;

  function navigate(next: Screen) {
    if (next === "startup") setStartupVisited(true);
    setScreen(next);
  }
  /// The Cleanup screen's own state, held here rather than inside the panel:
  /// an Analyze on a loaded profile is minutes of work, and a glance at Space
  /// or Settings used to throw it — and the last cleanup report, and the
  /// ticked boxes — away on the way back.
  const [cleanSession, setCleanSession] = useState<CleanSession>(emptyCleanSession);
  /// A status answer that began against a previous profile must not overwrite
  /// an explicit enter or leave that completed while it was in flight.
  const sandboxVersion = useRef(0);

  /// The backend is the authority: a reload of the webview must not lose a
  /// sandbox that is still open on the Rust side.
  useEffect(() => {
    let current = true;
    const version = sandboxVersion.current;
    void sandboxStatus()
      .then((status) => {
        if (current && version === sandboxVersion.current) setSandbox(status);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, []);

  async function onEnterSandbox() {
    if (engineBusy || sandboxBusy) return;
    const version = ++sandboxVersion.current;
    setSandboxBusy(true);
    try {
      const summary = await sandboxEnter();
      // The catalogue and the profile both change: measurements of the real
      // profile describe nothing that is on screen any more.
      if (version === sandboxVersion.current) {
        setCleanSession(emptyCleanSession);
        setSandbox(summary);
      }
      toast.success(t("sandbox.created"));
    } catch (err) {
      toastError(err, t, "sandbox.createFailed");
    } finally {
      setSandboxBusy(false);
    }
  }

  /// A failed leave is not "still in the sandbox" by assumption: the back end
  /// is the only authority on whether one is still active, so the failure path
  /// asks it rather than guessing. Guessing wrong in either direction is the
  /// dangerous case — a banner over the real profile, or none over the
  /// sandbox.
  async function onLeaveSandbox() {
    if (engineBusy || sandboxBusy) return;
    const version = ++sandboxVersion.current;
    setSandboxBusy(true);
    try {
      await sandboxLeave();
      if (version === sandboxVersion.current) {
        setCleanSession(emptyCleanSession);
        setSandbox(null);
      }
      toast.success(t("sandbox.removed"));
    } catch (err) {
      toastError(err, t, "sandbox.leaveFailed");
      try {
        const status = await sandboxStatus();
        if (version === sandboxVersion.current) setSandbox(status);
      } catch {
        // The status call failed too: the sandbox we know about stands, which
        // is the cautious answer.
      }
    } finally {
      setSandboxBusy(false);
    }
  }

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    syncWindowTheme(dark);
    try {
      localStorage.setItem(THEME_KEY, dark ? "dark" : "light");
    } catch {
      // Nothing to do: the theme still holds for this session.
    }
  }, [dark]);

  /// Once per version change, never on a first install: the notice exists to
  /// explain what moved under the user's feet, not to greet them.
  useEffect(() => {
    if (shouldAnnounce(readLastSeen(), whatsNew.version)) {
      toast.info(t("settings.whatsNew", { version: whatsNew.version }), {
        action: { label: t("common.view"), onClick: () => setScreen("settings") },
      });
    }
    markSeen(whatsNew.version);
  }, []);

  /// One check, once per start, and only once the user has said yes: on the
  /// first-launch question below or with the Settings switch. A background
  /// failure is never a toast: a cleaner has no business complaining about
  /// its own connectivity (docs/design-updater.md §4). It only ever notifies;
  /// installing is a separate, confirmed step in Settings.
  function checkAtStartup() {
    void checkForUpdates()
      .then((check) => {
        const latest = check.latest;
        if (!check.is_newer || latest === null) return;
        setLaunchUpdate(check);
        if (!shouldNotify(readLastNotified(), latest)) return;
        markNotified(latest);
        toast.info(t("updates.available", { version: latest }), {
          action: { label: t("common.view"), onClick: () => setScreen("settings") },
        });
      })
      .catch(() => {});
  }

  useEffect(() => {
    // The start right after an install attempt: still the old version means
    // the installer did not finish.
    const failed = takeFailedUpdate(whatsNew.version);
    if (failed) {
      toast.error(t("updates.install.incomplete", { version: failed }), {
        action: { label: t("common.view"), onClick: () => setScreen("settings") },
      });
    }

    if (readAutoCheck()) {
      checkAtStartup();
      return;
    }
    // Asked once, until answered: nothing leaves the machine before a yes.
    if (autoCheckAnswered()) return;
    toast.info(t("updates.ask.title"), {
      id: "update-consent",
      description: t("updates.ask.body"),
      duration: Infinity,
      action: {
        label: t("updates.ask.yes"),
        onClick: () => {
          writeAutoCheck(true);
          checkAtStartup();
        },
      },
      cancel: { label: t("updates.ask.no"), onClick: () => writeAutoCheck(false) },
    });
  }, []);

  /// One toast however many times the close button is pressed, leading to the
  /// Cleanup screen, where Cancel is.
  useEffect(() => {
    let stop: (() => void) | null = null;
    let gone = false;
    onCloseBlocked(() => {
      toast.info(t("clean.closeBlocked"), {
        id: "close-blocked",
        action: { label: t("common.view"), onClick: () => setScreen("clean") },
      });
    })
      .then((unlisten) => {
        if (gone) unlisten();
        else stop = unlisten;
      })
      .catch(() => {
        // Outside Tauri: no window to close.
      });
    return () => {
      gone = true;
      stop?.();
    };
  }, [t]);

  return (
    <AppShell
      screen={screen}
      onScreenChange={navigate}
      dark={dark}
      onToggleTheme={() => setDark((v) => !v)}
      sandbox={sandbox}
      onLeaveSandbox={() => void onLeaveSandbox()}
      sandboxDisabled={engineBusy || sandboxBusy}
    >
      {/* The panel remains mounted across navigation so an engine operation,
          its progress listener and its mode cannot be lost. The sandbox key
          still swaps the catalogue only after no operation is in flight. */}
      <div
        hidden={screen !== "clean"}
        className={screen === "clean" ? "flex min-h-0 flex-1 flex-col" : undefined}
      >
        <CleanPanel
          key={sandbox ? sandbox.root : "real"}
          sandbox={sandbox}
          session={cleanSession}
          onSessionChange={setCleanSession}
          onBusyChange={setCleanBusy}
          operationDisabled={sandboxBusy || spaceBusy || startupBusy || exclusionBusy}
        />
      </div>
      <div
        hidden={screen !== "space"}
        className={screen === "space" ? "flex min-h-0 flex-1 flex-col" : undefined}
      >
        <SpacePanel
          key={sandbox ? sandbox.root : "real"}
          sandbox={sandbox}
          onBusyChange={setSpaceBusy}
          operationDisabled={sandboxBusy || cleanBusy || startupBusy || exclusionBusy}
        />
      </div>
      {startupVisited && (
        <div
          hidden={screen !== "startup"}
          className={screen === "startup" ? "flex min-h-0 flex-1 flex-col" : undefined}
        >
          <StartupPanel
            key={sandbox ? sandbox.root : "real"}
            sandbox={sandbox}
            onBusyChange={setStartupBusy}
            operationDisabled={sandboxBusy || cleanBusy || spaceBusy || exclusionBusy}
          />
        </div>
      )}
      {screen === "settings" && (
        <SettingsPanel
          updateCheck={launchUpdate}
          sandbox={sandbox}
          sandboxBusy={sandboxBusy}
          sandboxDisabled={engineBusy}
          onEnterSandbox={() => void onEnterSandbox()}
          onLeaveSandbox={() => void onLeaveSandbox()}
          operationDisabled={sandboxBusy || cleanBusy || spaceBusy || startupBusy}
          onExclusionBusyChange={setExclusionBusy}
          onExclusionsChange={() => setCleanSession((previous) => ({
            ...previous,
            results: null,
            analyzedAt: null,
          }))}
        />
      )}
      <Toaster theme={dark ? "dark" : "light"} />
    </AppShell>
  );
}
