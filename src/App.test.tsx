import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { checkForUpdates, sandboxLeave, sandboxStatus, listRules, scan, clean } = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  sandboxLeave: vi.fn(),
  sandboxStatus: vi.fn(),
  listRules: vi.fn(),
  scan: vi.fn(),
  clean: vi.fn(),
}));
vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    listRules,
    runningBrowsers: () => Promise.resolve([]),
    listStartup: () => Promise.resolve([]),
    scan,
    clean,
    checkForUpdates,
    sandboxLeave,
    sandboxStatus,
  };
});

const { setTheme } = vi.hoisted(() => ({
  setTheme: vi.fn(() => Promise.resolve()),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTheme }),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
  Toaster: () => null,
}));

import App from "./App";
import { toast } from "sonner";
import { AUTO_CHECK_KEY, LAST_NOTIFIED_KEY } from "@/lib/updates";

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

beforeEach(() => {
  localStorage.clear();
  setTheme.mockClear();
  checkForUpdates.mockReset();
  sandboxLeave.mockReset();
  sandboxStatus.mockReset().mockResolvedValue(null);
  listRules.mockReset().mockResolvedValue([]);
  scan.mockReset().mockResolvedValue([]);
  clean.mockReset().mockResolvedValue({ freed_bytes: 0, deleted: 0, skipped: [] });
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
  it("never checks for updates when the switch has not been armed", async () => {
    stubPrefersDark(false);
    render(<App />);
    // Nothing to await on directly: give any stray microtask a chance to run,
    // then assert the network path was never touched.
    await Promise.resolve();
    expect(checkForUpdates).not.toHaveBeenCalled();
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

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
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
    await user.click(await screen.findByRole("button", { name: /Confirm cleanup/ }));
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
    await user.click(await screen.findByRole("button", { name: /Confirm cleanup/ }));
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
