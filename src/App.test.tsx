import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { createScanFixture } from "@/test/scan-fixture";
const snapshot = createScanFixture();

const { checkForUpdates, reportLaunch, sandboxLeave, sandboxStatus, listRules, scan, clean, spaceScan, listStartup, setStartupEnabled, listExclusions, addExclusion, removeExclusion } = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  reportLaunch: vi.fn(),
  sandboxLeave: vi.fn(),
  sandboxStatus: vi.fn(),
  listRules: vi.fn(),
  scan: vi.fn(),
  clean: vi.fn(),
  spaceScan: vi.fn(),
  listStartup: vi.fn(),
  setStartupEnabled: vi.fn(),
  listExclusions: vi.fn(),
  addExclusion: vi.fn(),
  removeExclusion: vi.fn(),
}));
/// The listener App registers for `close-blocked`, to play the event.
const closeBlocked = vi.hoisted(() => ({ emit: null as (() => void) | null }));
vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    listRules,
    runningBrowsers: () => Promise.resolve([]),
    listStartup,
    setStartupEnabled,
    spaceScan,
    scan: async (ids: string[]) => snapshot.capture(await scan(ids)),
    scanSelection: (scanId: number, ids: string[]) => snapshot.selection(scanId, ids),
    scanPaths: (scanId: number, ruleId: string, offset: number) => snapshot.page(scanId, ruleId, offset),
    clean,
    checkForUpdates,
    reportLaunch,
    sandboxLeave,
    sandboxStatus,
    listExclusions,
    addExclusion,
    removeExclusion,
    onCloseBlocked: (cb: () => void) => {
      closeBlocked.emit = cb;
      return Promise.resolve(() => {});
    },
  };
});

const { setTheme } = vi.hoisted(() => ({
  setTheme: vi.fn(() => Promise.resolve()),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTheme }),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), custom: vi.fn(), dismiss: vi.fn() },
  Toaster: () => null,
}));

import App from "./App";
import { clickConfirm } from "@/test/confirm";
import { toast } from "sonner";
import type { ReactNode } from "react";
import { I18nProvider } from "@/i18n";
import { AUTO_CHECK_KEY, LAST_NOTIFIED_KEY, PENDING_UPDATE_KEY } from "@/lib/updates";
import { INSTALL_ID_KEY, TELEMETRY_KEY } from "@/lib/telemetry";

function stubPrefersDark(dark: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: dark && query.includes("prefers-color-scheme: dark"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })),
  });
}

/// The first-launch cards are custom toasts: draw the one App handed to
/// sonner under `id`, inside the providers the real Toaster sits in.
async function showCard(id: "update-consent" | "telemetry-notice") {
  await waitFor(() =>
    expect(toast.custom).toHaveBeenCalledWith(expect.any(Function), {
      id,
      duration: Infinity,
    }),
  );
  const call = vi.mocked(toast.custom).mock.calls.find(([, options]) => options?.id === id)!;
  const draw = call[0] as (id: string) => ReactNode;
  render(<I18nProvider>{draw(id)}</I18nProvider>);
}

const showConsent = () => showCard("update-consent");

function customToastIds(): unknown[] {
  return vi.mocked(toast.custom).mock.calls.map(([, options]) => options?.id);
}

beforeEach(() => {
  snapshot.reset();
  localStorage.clear();
  setTheme.mockClear();
  checkForUpdates.mockReset();
  reportLaunch.mockReset().mockResolvedValue(undefined);
  vi.mocked(toast.custom).mockClear();
  vi.mocked(toast.dismiss).mockClear();
  sandboxLeave.mockReset();
  sandboxStatus.mockReset().mockResolvedValue(null);
  listRules.mockReset().mockResolvedValue([]);
  scan.mockReset().mockResolvedValue([]);
  clean.mockReset().mockResolvedValue({ freed_bytes: 0, deleted: 0, skipped: [] });
  spaceScan.mockReset().mockResolvedValue({ roots: [], files: [], folders: [], skipped_files: 0, skipped_roots: [] });
  listStartup.mockReset().mockResolvedValue([]);
  setStartupEnabled.mockReset().mockResolvedValue(undefined);
  listExclusions.mockReset().mockResolvedValue([]);
  addExclusion.mockReset();
  removeExclusion.mockReset().mockResolvedValue(undefined);
  vi.mocked(toast.info).mockClear();
  vi.mocked(toast.error).mockClear();
  document.documentElement.classList.remove("dark");
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "matchMedia");
});

describe("theme", () => {
  it("follows prefers-color-scheme on first launch", () => {
    stubPrefersDark(true);
    render(<App />);
    expect(document.documentElement).toHaveClass("dark");
  });

  it("the remembered choice wins over the system", () => {
    stubPrefersDark(true);
    localStorage.setItem("wincleaner.theme", "light");
    render(<App />);
    expect(document.documentElement).not.toHaveClass("dark");
  });

  it("the toggle persists the choice", async () => {
    const user = userEvent.setup();
    stubPrefersDark(false);
    render(<App />);
    await user.click(screen.getByTestId("theme-toggle"));
    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem("wincleaner.theme")).toBe("dark");
  });

  it("also switches the window theme (Windows title bar)", async () => {
    const user = userEvent.setup();
    stubPrefersDark(false);
    render(<App />);
    expect(setTheme).toHaveBeenLastCalledWith("light");
    await user.click(screen.getByTestId("theme-toggle"));
    expect(setTheme).toHaveBeenLastCalledWith("dark");
  });
});

describe("the startup update consent gate", () => {
  // The usage statistics card comes first on a first launch; these tests
  // start from a copy where it has been answered.
  beforeEach(() => localStorage.setItem(TELEMETRY_KEY, "off"));

  it("never checks for updates when the switch has not been armed", async () => {
    stubPrefersDark(false);
    render(<App />);
    // Nothing to await on directly: give any stray microtask a chance to run,
    // then assert the network path was never touched.
    await Promise.resolve();
    expect(checkForUpdates).not.toHaveBeenCalled();
  });

  /// The first-launch question: nothing leaves the machine before a yes.
  it("asks once at first launch, and checks only after a yes", async () => {
    stubPrefersDark(false);
    checkForUpdates.mockResolvedValue({
      current: "0.1.0",
      latest: "0.1.0",
      is_newer: false,
      notes: null,
      url: null,
      published_at: null,
    });
    render(<App />);
    const user = userEvent.setup();
    await showConsent();
    expect(checkForUpdates).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Check for updates at startup?" })).toHaveAccessibleDescription(
      expect.stringContaining("no identifier"),
    );
    await user.click(screen.getByRole("button", { name: "Yes, check at startup" }));
    expect(localStorage.getItem(AUTO_CHECK_KEY)).toBe("true");
    expect(toast.dismiss).toHaveBeenCalledWith("update-consent");
    await waitFor(() => expect(checkForUpdates).toHaveBeenCalledTimes(1));
  });

  it("remembers a no, and never asks again once answered", async () => {
    stubPrefersDark(false);
    render(<App />);
    const user = userEvent.setup();
    await showConsent();
    await user.click(screen.getByRole("button", { name: "No, I’ll check myself" }));
    expect(localStorage.getItem(AUTO_CHECK_KEY)).toBe("false");
    expect(toast.dismiss).toHaveBeenCalledWith("update-consent");
    expect(checkForUpdates).not.toHaveBeenCalled();
    cleanup();
    vi.mocked(toast.custom).mockClear();

    render(<App />);
    await Promise.resolve();
    expect(toast.custom).not.toHaveBeenCalled();
  });

  it("says once when the last install did not finish", async () => {
    stubPrefersDark(false);
    localStorage.setItem(AUTO_CHECK_KEY, "false");
    localStorage.setItem(PENDING_UPDATE_KEY, "99.0.0");
    render(<App />);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "The update to WinCleaner 99.0.0 did not finish. You can try again from Settings.",
        expect.anything(),
      ),
    );
    expect(localStorage.getItem(PENDING_UPDATE_KEY)).toBeNull();
  });

  it("checks exactly once at startup when armed, and toasts once on a newer version", async () => {
    stubPrefersDark(false);
    localStorage.setItem(AUTO_CHECK_KEY, "true");
    checkForUpdates.mockResolvedValue({
      current: "0.1.0",
      latest: "0.2.0",
      is_newer: true,
      notes: null,
      url: null,
      published_at: null,
    });

    render(<App />);

    await waitFor(() => expect(checkForUpdates).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1));
    expect(toast.info).toHaveBeenCalledWith(
      "WinCleaner 0.2.0 is available",
      expect.anything(),
    );
    expect(localStorage.getItem(LAST_NOTIFIED_KEY)).toBe("0.2.0");
  });
});

describe("anonymous usage statistics", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  /// On by default, but never before the user has been told.
  it("shows the card on first launch, sends nothing, and holds the update question back", async () => {
    stubPrefersDark(false);
    render(<App />);
    await showCard("telemetry-notice");
    expect(screen.getByRole("group", { name: "Anonymous usage statistics are on" })).toHaveAccessibleDescription(
      expect.stringContaining("Never your files, paths, names or what you clean"),
    );
    expect(reportLaunch).not.toHaveBeenCalled();
    expect(customToastIds()).toEqual(["telemetry-notice"]);
    expect(localStorage.getItem(TELEMETRY_KEY)).toBe("notified");
  });

  it("sends one signal as a new install on OK, keeps the identifier, then asks about updates", async () => {
    stubPrefersDark(false);
    render(<App />);
    const user = userEvent.setup();
    await showCard("telemetry-notice");
    await user.click(screen.getByRole("button", { name: "OK" }));
    expect(toast.dismiss).toHaveBeenCalledWith("telemetry-notice");
    expect(localStorage.getItem(TELEMETRY_KEY)).toBe("on");
    expect(reportLaunch).toHaveBeenCalledTimes(1);
    const [id, isNew, language] = reportLaunch.mock.calls[0];
    expect(id).toMatch(UUID);
    expect(isNew).toBe(true);
    expect(language).toBe("en");
    await waitFor(() => expect(localStorage.getItem(INSTALL_ID_KEY)).toBe(id));
    expect(customToastIds()).toEqual(["telemetry-notice", "update-consent"]);
  });

  it("turning it off on the card sends nothing, ever, and still asks about updates", async () => {
    stubPrefersDark(false);
    render(<App />);
    const user = userEvent.setup();
    await showCard("telemetry-notice");
    await user.click(screen.getByRole("button", { name: "Turn off" }));
    expect(localStorage.getItem(TELEMETRY_KEY)).toBe("off");
    expect(customToastIds()).toEqual(["telemetry-notice", "update-consent"]);
    cleanup();
    vi.mocked(toast.custom).mockClear();

    render(<App />);
    await Promise.resolve();
    expect(reportLaunch).not.toHaveBeenCalled();
    expect(customToastIds()).not.toContain("telemetry-notice");
    expect(localStorage.getItem(INSTALL_ID_KEY)).toBeNull();
  });

  /// The card is shown once: unanswered, the statistics are on, as it said.
  it("sends at the next start when the card went unanswered, without showing it again", async () => {
    stubPrefersDark(false);
    localStorage.setItem(TELEMETRY_KEY, "notified");
    render(<App />);
    await waitFor(() => expect(reportLaunch).toHaveBeenCalledTimes(1));
    expect(reportLaunch.mock.calls[0][1]).toBe(true);
    expect(customToastIds()).toEqual(["update-consent"]);
  });

  it("reuses the kept identifier, as a returning install", async () => {
    stubPrefersDark(false);
    const kept = "0f8fad5b-d9cb-469f-a165-70867728950e";
    localStorage.setItem(TELEMETRY_KEY, "on");
    localStorage.setItem(INSTALL_ID_KEY, kept);
    localStorage.setItem(AUTO_CHECK_KEY, "false");
    render(<App />);
    await waitFor(() => expect(reportLaunch).toHaveBeenCalledWith(kept, false, "en"));
    expect(toast.custom).not.toHaveBeenCalled();
  });

  /// An install first opened offline is counted the next time, not lost.
  it("does not keep an identifier whose signal failed", async () => {
    stubPrefersDark(false);
    localStorage.setItem(TELEMETRY_KEY, "on");
    reportLaunch.mockRejectedValue("offline");
    render(<App />);
    await waitFor(() => expect(reportLaunch).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(localStorage.getItem(INSTALL_ID_KEY)).toBeNull();
  });

  it("never sends once turned off", async () => {
    stubPrefersDark(false);
    localStorage.setItem(TELEMETRY_KEY, "off");
    render(<App />);
    await Promise.resolve();
    expect(reportLaunch).not.toHaveBeenCalled();
  });
});

/// The back end is the only authority on whether a sandbox is still open. A
/// leave that fails used to clear the banner regardless, which left a user
/// looking at a "real profile" screen while the engine was still pointed at
/// the sandbox — or the reverse.
describe("leaving the sandbox when it fails", () => {
  const SANDBOX = {
    root: String.raw`C:\Users\T\AppData\Local\Temp\wincleaner-sandbox-1a2b`,
    sentinels: 52,
    junk: 119,
    winapp2_rules: 14,
  };

  async function leaveOnce() {
    const user = userEvent.setup();
    stubPrefersDark(false);
    render(<App />);
    await screen.findByTestId("sandbox-banner");
    await user.click(screen.getByRole("button", { name: "Leave" }));
  }

  it("keeps the banner when the back end still reports the sandbox active", async () => {
    sandboxStatus.mockResolvedValue(SANDBOX);
    sandboxLeave.mockRejectedValue("The sandbox is still active: …");

    await leaveOnce();

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("The sandbox could not be left.", {
        description: "The sandbox is still active: …",
      }),
    );
    await waitFor(() => expect(sandboxStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("sandbox-banner")).toBeInTheDocument();
  });

  it("clears the banner when the back end reports no sandbox any more", async () => {
    sandboxStatus.mockResolvedValueOnce(SANDBOX).mockResolvedValueOnce(null);
    sandboxLeave.mockRejectedValue("task interrupted");

    await leaveOnce();

    await waitFor(() => expect(screen.queryByTestId("sandbox-banner")).toBeNull());
  });
});

/// An Analyze on a loaded profile is minutes of work. It used to live inside
/// `CleanPanel`, which the screen switch unmounts: a glance at Space or
/// Settings threw the figures — and the ticked boxes — away.
describe("operations across navigation", () => {
  it("keeps an in-flight Space measurement and blocks profile changes until it finishes", async () => {
    const user = userEvent.setup();
    let finish!: (value: unknown) => void;
    spaceScan.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Space" }));
    await user.click(screen.getByRole("button", { name: "Measure" }));
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByTestId("create-sandbox")).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Space" }));
    expect(screen.getByRole("button", { name: "Measuring…" })).toBeDisabled();
    expect(spaceScan).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({
        roots: [{ name: "downloads", path: "C:\\Users\\T\\Downloads", bytes: 4096, files: 2 }],
        files: [], folders: [], skipped_files: 0, skipped_roots: [],
      });
    });
    expect(screen.getByTestId("space-total")).toHaveTextContent("4 KB");
    await user.click(screen.getByRole("button", { name: "Cleanup" }));
    await user.click(screen.getByRole("button", { name: "Space" }));
    expect(screen.getByTestId("space-total")).toHaveTextContent("4 KB");
    expect(spaceScan).toHaveBeenCalledTimes(1);
  });

  it("keeps a startup change active and blocks entering the sandbox from Settings", async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    listStartup.mockResolvedValue([{ id: "run:Notes", name: "Notes", command: "notes.exe", source: "run", enabled: true }]);
    setStartupEnabled.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Startup" }));
    await user.click(await screen.findByLabelText("Enable Notes"));
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByTestId("create-sandbox")).toBeDisabled();
    await act(async () => { finish(); });
    expect(screen.getByTestId("create-sandbox")).toBeEnabled();
    expect(setStartupEnabled).toHaveBeenCalledTimes(1);
  });
});

describe("the Cleanup screen across a navigation", () => {
  const RULES = [
    {
      id: "windows.temp",
      category: "System",
      label: "Temporary files",
      risk: "low",
      kind: "files",
      default_checked: true,
    },
  ];

  /// The back end refuses the close while a Clean deletes. Without a word the
  /// close button would seem dead; the toast says why and leads to Cancel.
  it("explains a refused close and leads back to the cleanup", async () => {
    const user = userEvent.setup();
    stubPrefersDark(false);
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Settings" });
    await waitFor(() => expect(closeBlocked.emit).not.toBeNull());

    act(() => closeBlocked.emit!());
    expect(toast.info).toHaveBeenCalledWith(
      "WinCleaner can’t close while the cleanup is deleting files. Close it again once the cleanup has finished, or cancel the operation to stop at the next file.",
      expect.objectContaining({ id: "close-blocked", action: expect.objectContaining({ label: "View" }) }),
    );
    const action = (vi.mocked(toast.info).mock.lastCall?.[1] as unknown as { action: { onClick: () => void } }).action;
    act(() => action.onClick());
    expect(screen.getByRole("button", { name: "Cleanup" })).toHaveAttribute("aria-current", "page");
  });

  it("keeps the analysis and the selection after a trip to Settings", async () => {
    const user = userEvent.setup();
    stubPrefersDark(false);
    listRules.mockResolvedValue(RULES);
    scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 3, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    render(<App />);

    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    expect(await screen.findByTestId("total-bytes")).toHaveTextContent("2 KB");

    await user.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Settings" });
    await user.click(screen.getByRole("button", { name: "Cleanup" }));

    // The figures are still there, and `scan` was not run a second time.
    expect(await screen.findByTestId("total-bytes")).toHaveTextContent("2 KB");
    expect(scan).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Temporary files")).toBeChecked();
  });

  it.each([false, true])("invalidates the cleanup preview after removing an exclusion (list refresh fails: %s)", async (refreshFails) => {
    const user = userEvent.setup();
    stubPrefersDark(false);
    listRules.mockResolvedValue(RULES);
    const exclusion = { rule_id: "windows.temp", rule_label: "Temporary files", pattern: "%TEMP%\\a.txt", added: "2026-10-01", orphaned: false };
    listExclusions.mockResolvedValueOnce([exclusion]);
    if (refreshFails) listExclusions.mockRejectedValueOnce("cannot refresh");
    scan.mockResolvedValue([{ rule_id: "windows.temp", file_count: 1, total_bytes: 1024,
      paths: ["C:\\Users\\T\\AppData\\Local\\Temp\\b.txt"], skipped: 0 }]);
    render(<App />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    expect(await screen.findByTestId("total-bytes")).toHaveTextContent("1 KB");
    await user.click(screen.getByRole("button", { name: "Clean 1 KB" }));
    expect(await screen.findByTestId("confirm-clean")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: /Stop excluding.*a\.txt/ }));
    await waitFor(() => expect(removeExclusion).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "Cleanup" }));
    expect(screen.queryByTestId("total-bytes")).toBeNull();
    expect(screen.queryByTestId("confirm-clean")).toBeNull();
    expect(screen.getByLabelText("Temporary files")).toBeChecked();
    expect(screen.getByRole("button", { name: "Clean" })).toBeDisabled();
    expect(clean).not.toHaveBeenCalled();
  });

  it("keeps a deferred cleanup active across navigation and blocks sandbox transitions", async () => {
    const user = userEvent.setup();
    let finish!: (report: { freed_bytes: number; deleted: number; skipped: [] }) => void;
    stubPrefersDark(false);
    listRules.mockResolvedValue(RULES);
    scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 3, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    clean.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(<App />);

    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: "Clean 2 KB" }));
    await clickConfirm(user);
    await waitFor(() => expect(clean).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole("button", { name: "Settings" }));
    const createSandbox = await screen.findByTestId("create-sandbox");
    expect(createSandbox).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Cleanup" }));
    expect(screen.getByRole("button", { name: /Cleaning/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Analyze" })).toBeDisabled();
    expect(clean).toHaveBeenCalledTimes(1);

    finish({ freed_bytes: 2048, deleted: 3, skipped: [] });
    expect(await screen.findByTestId("clean-report")).toHaveTextContent("2 KB");
  });

  it("exports the mode used for cleanup after navigating and choosing the next mode", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    stubPrefersDark(false);
    listRules.mockResolvedValue(RULES);
    scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 3, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    clean.mockResolvedValue({ freed_bytes: 2048, deleted: 3, skipped: [] });
    render(<App />);

    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: "Clean 2 KB" }));
    await clickConfirm(user);
    await screen.findByTestId("clean-report");

    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(screen.getByRole("button", { name: "Cleanup" }));
    await user.selectOptions(screen.getByLabelText("Deletion mode"), "permanent");
    await user.click(screen.getByTestId("copy-report"));
    await user.click(screen.getByTestId("copy-report-json"));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText.mock.calls[0][0]).toContain("Mode: Auto");
    expect(JSON.parse(writeText.mock.calls[1][0] as string)).toMatchObject({ mode: "auto" });
  });
});
