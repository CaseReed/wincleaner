import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { createScanFixture } from "@/test/scan-fixture";

const snapshot = createScanFixture();

const api = {
  listRules: vi.fn(),
  rulesSummary: vi.fn(),
  scan: vi.fn(),
  scanSelection: vi.fn(),
  scanPaths: vi.fn(),
  clean: vi.fn(),
  cancelOperation: vi.fn(),
  runningBrowsers: vi.fn(),
  quitBrowser: vi.fn(),
  closeBrowser: vi.fn(),
  onScanProgress: vi.fn(),
  onCleanProgress: vi.fn(),
  sandboxVerify: vi.fn(),
  addExclusion: vi.fn(),
};

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    listRules: () => api.listRules(),
    rulesSummary: () => api.rulesSummary(),
    scan: async (ids: string[], operationId: string) => snapshot.capture(await api.scan(ids, operationId)),
    scanSelection: (scanId: number, ids: string[]) => api.scanSelection(scanId, ids),
    scanPaths: (scanId: number, ruleId: string, offset: number) => api.scanPaths(scanId, ruleId, offset),
    clean: (ids: string[], mode: string, scanId: number, operationId: string) => api.clean(ids, mode, scanId, operationId),
    cancelOperation: (operationId: string) => api.cancelOperation(operationId),
    runningBrowsers: () => api.runningBrowsers(),
    quitBrowser: (process: string, withWindows?: boolean) => api.quitBrowser(process, withWindows),
    closeBrowser: (process: string) => api.closeBrowser(process),
    onScanProgress: (cb: (p: unknown) => void) => api.onScanProgress(cb),
    onCleanProgress: (cb: (p: unknown) => void) => api.onCleanProgress(cb),
    sandboxVerify: (ids: string[]) => api.sandboxVerify(ids),
    addExclusion: (ruleId: string, index: number, scope: string, scanId: number, global: boolean) =>
      api.addExclusion(ruleId, index, scope, scanId, global),
  };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

/// Counts the renders of each open path list, by rule; the list itself is the
/// real one.
const pathListRenders = vi.hoisted(() => vi.fn<(ruleId: string) => void>());
vi.mock("./RulePaths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./RulePaths")>();
  return {
    RulePaths: (props: Parameters<typeof actual.RulePaths>[0]) => {
      pathListRenders(props.result.rule_id);
      return <actual.RulePaths {...props} />;
    },
  };
});

import { toast } from "sonner";
import { ANALYSIS_MAX_AGE_MS, CONFIRM_ARM_MS, CleanPanel } from "./CleanPanel";
import { clickConfirm } from "@/test/confirm";
import { I18nProvider, LANGUAGE_KEY, useI18n } from "@/i18n";

const RULES = [
  {
    id: "windows.temp",
    category: "System",
    label: "Temporary files",
    label_fr: "Fichiers temporaires",
    risk: "low",
    kind: "files",
    default_checked: true,
  },
  { id: "edge.cache", category: "Browsers", label: "Microsoft Edge cache", risk: "low", kind: "files", default_checked: true },
];

const RECYCLE_BIN = {
  id: "windows.recycle-bin",
  category: "System",
  label: "Recycle Bin",
  risk: "low",
  kind: "recycle-bin",
  default_checked: false,
};

type Progress = {
  done: number;
  total: number;
  rule_id: string;
  label: string;
  total_bytes: number;
  running?: { rule_id: string; label: string }[];
};

type CleanStep = {
  done_rules: number;
  total_rules: number;
  rule_id: string;
  label: string;
  files_deleted: number;
  bytes_freed: number;
  bytes_recycled?: number;
};

/// Set by the `onScanProgress` mock: lets a test play the events the Rust side
/// would emit, in the middle of a scan that has not resolved yet.
let emitProgress: (p: Progress) => void = () => {};
let unlisten = vi.fn();
/// The same, for the `clean-progress` events of a clean still running.
let emitClean: (p: CleanStep) => void = () => {};
let cleanUnlisten = vi.fn();

describe("CleanPanel", () => {
  beforeEach(() => {
    snapshot.reset();
    api.scanSelection.mockReset().mockImplementation(snapshot.selection);
    api.scanPaths.mockReset().mockImplementation(snapshot.page);
    emitProgress = () => {};
    unlisten = vi.fn();
    api.onScanProgress.mockReset().mockImplementation((cb: (p: Progress) => void) => {
      emitProgress = cb;
      return Promise.resolve(unlisten);
    });
    emitClean = () => {};
    cleanUnlisten = vi.fn();
    api.onCleanProgress.mockReset().mockImplementation((cb: (p: CleanStep) => void) => {
      emitClean = cb;
      return Promise.resolve(cleanUnlisten);
    });
    api.listRules.mockReset().mockResolvedValue(RULES);
    api.scan.mockReset().mockResolvedValue([]);
    api.cancelOperation.mockReset().mockResolvedValue(true);
    api.clean.mockReset().mockResolvedValue({ freed_bytes: 0, deleted: 0, skipped: [] });
    api.runningBrowsers.mockReset().mockResolvedValue([]);
    api.quitBrowser.mockReset().mockResolvedValue(9);
    api.closeBrowser.mockReset().mockResolvedValue("closed");
    api.sandboxVerify.mockReset();
    vi.mocked(toast.error).mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.info).mockReset();
    vi.mocked(toast.warning).mockReset();
    api.addExclusion.mockReset().mockResolvedValue({
      rule_id: "windows.temp",
      rule_label: "Temporary files",
      pattern: String.raw`%TEMP%\a.txt`,
      added: "2026-09-12",
      orphaned: false,
    });
    api.rulesSummary.mockReset().mockResolvedValue({
      native: 10,
      winapp2_retained: 1200,
      winapp2_detected: 42,
      winapp2_dropped: 900,
    });
  });

  // A test that switches to fake timers and fails before its own `finally`
  // would otherwise leave every later test hanging on a timer that never
  // fires.
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the rules grouped by category", async () => {
    render(<CleanPanel />);
    expect(await screen.findByText("System")).toBeInTheDocument();
    expect(screen.getByText("Browsers")).toBeInTheDocument();
    expect(screen.getByLabelText("Temporary files")).toBeInTheDocument();
    expect(screen.getByLabelText("Microsoft Edge cache")).toBeInTheDocument();
  });

  /// Scanning is read-only: unchecking a rule must not cost the user the
  /// knowledge of what it holds. The checkbox decides what Clean deletes, not
  /// what Analyze measures.
  it("measures every available rule, checked or not", async () => {
    const user = userEvent.setup();
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByLabelText("Microsoft Edge cache"));
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() =>
      expect(api.scan).toHaveBeenCalledWith(["windows.temp", "edge.cache"], expect.any(String))
    );
  });

  it("shows the size of an unchecked rule after a scan", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByLabelText("Microsoft Edge cache"));
    await user.click(screen.getByRole("button", { name: /Analyze/ }));

    expect(await screen.findByTestId("result-edge.cache")).toHaveTextContent("1 KB");
    expect(screen.getByLabelText("Microsoft Edge cache")).not.toBeChecked();
  });

  /// The hero answers "what will Clean free", not "what is lying around":
  /// the unchecked bytes are stated separately instead of being folded in.
  it("counts only the checked rules in the total, the gauge and the Clean label", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByLabelText("Microsoft Edge cache"));
    await user.click(screen.getByRole("button", { name: /Analyze/ }));

    expect(await screen.findByTestId("total-bytes")).toHaveTextContent("2 KB");
    expect(screen.getByTestId("unchecked-bytes")).toHaveTextContent("1 KB more in unchecked rules");
    expect(screen.getByRole("button", { name: /^Clean/ })).toHaveTextContent("2 KB");
    // The gauge draws the checked rules only.
    expect(screen.getAllByTestId("gauge-segment")).toHaveLength(1);
  });

  it("uses unique backend totals for shared files in the hero, gauge and confirmation", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
    ]);
    api.scanSelection.mockResolvedValue({ file_count: 1, total_bytes: 1024,
      by_rule: { "windows.temp": 1024, "edge.cache": 0 } });
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() => expect(screen.getByTestId("total-bytes")).toHaveTextContent("1 KB"));
    expect(screen.getByRole("img", { name: /Reclaimable/ })).toHaveAccessibleName("Reclaimable 1 KB: Temporary files 1 KB");
    expect(screen.queryByTestId("unchecked-bytes")).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    expect(await screen.findByTestId("confirm-clean")).toHaveTextContent("1 KB");
    expect(screen.getByTestId("confirm-clean")).not.toHaveTextContent("2 KB");
  });

  it("cannot confirm cleanup before the snapshot totals have been validated", async () => {
    const user = userEvent.setup();
    let finish!: (totals: { file_count: number; total_bytes: number; by_rule: Record<string, number> }) => void;
    const pending = new Promise((resolve) => { finish = resolve; });
    api.scan.mockResolvedValue([{ rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 }]);
    api.scanSelection.mockReturnValue(pending);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("result-windows.temp");
    const cleanButton = screen.getByRole("button", { name: /^Clean/ });
    expect(cleanButton).toBeDisabled();
    await user.click(cleanButton);
    expect(screen.queryByTestId("confirm-clean")).toBeNull();
    expect(api.clean).not.toHaveBeenCalled();
    await act(async () => finish({ file_count: 1, total_bytes: 1024, by_rule: { "windows.temp": 1024 } }));
    expect(cleanButton).toBeEnabled();
  });

  it("does not load paths until a rule is expanded", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([{ rule_id: "windows.temp", file_count: 1, total_bytes: 1024,
      paths: ["C:\\sandbox\\one.tmp"], skipped: 0 }]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    const toggle = await screen.findByTestId("toggle-paths-windows.temp");
    expect(api.scanPaths).not.toHaveBeenCalled();
    await user.click(toggle);
    await screen.findByTestId("exclude-file-windows.temp-0");
    expect(api.scanPaths).toHaveBeenCalledExactlyOnceWith(1, "windows.temp", 0);
  });

  it("hides the unchecked line when every measured rule is checked", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));

    expect(await screen.findByTestId("total-bytes")).toHaveTextContent("3 KB");
    expect(screen.queryByTestId("unchecked-bytes")).toBeNull();
  });

  /// Re-deciding what to delete is not a reason to re-walk the disk: the
  /// measurements stand until the next Analyze.
  it("keeps the results and updates the total when a rule is toggled after a scan", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    expect(await screen.findByTestId("total-bytes")).toHaveTextContent("3 KB");

    await user.click(screen.getByLabelText("Microsoft Edge cache"));

    expect(api.scan).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("total-bytes")).toHaveTextContent("2 KB");
    expect(screen.getByTestId("unchecked-bytes")).toHaveTextContent("1 KB");
    // The row keeps the size it was measured at.
    expect(screen.getByTestId("result-edge.cache")).toHaveTextContent("1 KB");
  });

  it("cleans the checked rules only, never the ones merely measured", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");

    await user.click(screen.getByLabelText("Microsoft Edge cache"));
    await user.click(screen.getByRole("button", { name: /^Clean/ }));

    const confirmation = await screen.findByTestId("confirm-clean");
    expect(confirmation).toHaveTextContent("2 KB");
    expect(confirmation).not.toHaveTextContent("Microsoft Edge cache");

    await clickConfirm(user);
    await waitFor(() =>
      expect(api.clean).toHaveBeenCalledWith(["windows.temp"], "auto", 1, expect.any(String))
    );
  });

  it("shows the size per rule, the total and the expandable paths", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      {
        rule_id: "windows.temp",
        file_count: 2,
        total_bytes: 2048,
        paths: [String.raw`C:\Users\T\AppData\Local\Temp\a.txt`],
        skipped: 0,
      },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 3 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));

    expect(await screen.findByTestId("total-bytes")).toHaveTextContent("3 KB");
    expect(screen.getByTestId("result-windows.temp")).toHaveTextContent("2 KB");
    expect(screen.getByTestId("result-windows.temp")).toHaveTextContent("2 files");
    expect(screen.getByTestId("result-edge.cache")).toHaveTextContent("3 skipped");

    expect(screen.queryByText(String.raw`C:\Users\T\AppData\Local\Temp\a.txt`)).toBeNull();
    await user.click(screen.getByTestId("toggle-paths-windows.temp"));
    expect(
      await screen.findByText(String.raw`C:\Users\T\AppData\Local\Temp\a.txt`)
    ).toBeInTheDocument();
  });

  /// `aria-expanded` alone says something folds; `aria-controls` says what.
  it("points each category header at the rows it folds", async () => {
    render(<CleanPanel />);
    const header = await screen.findByTestId("toggle-category-System");
    const listId = header.getAttribute("aria-controls");
    expect(listId).toBeTruthy();
    expect(document.getElementById(listId!)).toContainElement(
      screen.getByLabelText("Temporary files")
    );
  });

  it("makes the path list a named region behind a labelled toggle", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      {
        rule_id: "windows.temp",
        file_count: 1,
        total_bytes: 2048,
        paths: [String.raw`C:\Users\T\AppData\Local\Temp\a.txt`],
        skipped: 0,
      },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));

    const trigger = await screen.findByTestId("toggle-paths-windows.temp");
    expect(trigger).toHaveAccessibleName("Show the paths of Temporary files");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls");
    expect(
      await screen.findByRole("region", { name: "Paths of Temporary files" })
    ).toHaveTextContent(String.raw`C:\Users\T\AppData\Local\Temp\a.txt`);
  });

  describe("exclusions", () => {
    const TWO_PATHS = [
      {
        rule_id: "windows.temp",
        file_count: 2,
        total_bytes: 2048,
        paths: [
          String.raw`C:\Users\T\AppData\Local\Temp\a.txt`,
          String.raw`C:\Users\T\AppData\Local\Temp\b.txt`,
        ],
        skipped: 0,
      },
    ];

    async function openPaths() {
      const user = userEvent.setup();
      api.scan.mockResolvedValue(TWO_PATHS);
      render(<CleanPanel />);
      await screen.findByLabelText("Temporary files");
      await user.click(screen.getByRole("button", { name: /Analyze/ }));
      await user.click(await screen.findByTestId("toggle-paths-windows.temp"));
      return user;
    }

    /// The two actions carry the path and the rule in their accessible name:
    /// the icons repeat on every row, so "Exclude this file" alone would name
    /// nothing in particular.
    it("offers a file and a folder action on each path, both named", async () => {
      await openPaths();
      expect(screen.getByTestId("exclude-file-windows.temp-0")).toHaveAccessibleName(
        String.raw`Exclude C:\Users\T\AppData\Local\Temp\a.txt from Temporary files`,
      );
      expect(screen.getByTestId("exclude-folder-windows.temp-1")).toHaveAccessibleName(
        String.raw`Exclude the folder holding C:\Users\T\AppData\Local\Temp\b.txt from Temporary files`,
      );
    });

    /// The command takes an index, never a path: that is the invariant the
    /// whole feature is built around (CLAUDE.md).
    it("sends the index and the scope, never the path", async () => {
      const user = await openPaths();
      await user.click(screen.getByTestId("exclude-file-windows.temp-1"));

      expect(api.addExclusion).toHaveBeenCalledWith("windows.temp", 1, "file", 1, false);
      const sent = api.addExclusion.mock.calls[0];
      expect(sent.some((arg: unknown) => String(arg).includes("C:"))).toBe(false);
    });

    it("passes the folder scope when the folder action is used", async () => {
      const user = await openPaths();
      await user.click(screen.getByTestId("exclude-folder-windows.temp-0"));
      expect(api.addExclusion).toHaveBeenCalledWith("windows.temp", 0, "folder", 1, false);
    });

    it.each(["file", "folder"])("invalidates the complete preview after a %s exclusion and preserves selection", async (scope) => {
      const user = await openPaths();
      expect(screen.getByTestId("result-windows.temp")).toHaveTextContent("2 files");
      await user.click(screen.getByTestId(`exclude-${scope}-windows.temp-0`));
      await waitFor(() => expect(screen.queryByTestId("result-windows.temp")).toBeNull());
      expect(screen.queryByTestId("total-bytes")).toBeNull();
      expect(screen.queryByTestId("exclude-file-windows.temp-1")).toBeNull();
      expect(screen.getByLabelText("Temporary files")).toBeChecked();
      expect(screen.getByRole("button", { name: /^Clean/ })).toBeDisabled();
      expect(api.clean).not.toHaveBeenCalled();
    });

    it("sends the global protection choice with the same snapshot handle", async () => {
      const user = await openPaths();
      await user.click(screen.getByRole("checkbox", { name: "Protect across all cleaning rules" }));
      await user.click(screen.getByTestId("exclude-file-windows.temp-1"));
      expect(api.addExclusion).toHaveBeenCalledWith("windows.temp", 1, "file", 1, true);
      await waitFor(() => expect(screen.queryByTestId("total-bytes")).toBeNull());
    });

    /// The pressed button goes with the analysis: without a target, the focus
    /// falls back to the top of the page.
    it("moves the focus to the rule once its path is excluded", async () => {
      const user = await openPaths();
      await user.click(screen.getByTestId("exclude-file-windows.temp-0"));
      await waitFor(() => expect(screen.queryByTestId("result-windows.temp")).toBeNull());
      await waitFor(() => expect(screen.getByLabelText("Temporary files")).toHaveFocus());
    });

    it("gives the pressed button its focus back when the back end refuses", async () => {
      let refuse!: (reason: string) => void;
      api.addExclusion.mockImplementation(() => new Promise((_, reject) => { refuse = reject; }));
      const user = await openPaths();
      const button = screen.getByTestId("exclude-folder-windows.temp-1");
      await user.click(button);
      await waitFor(() => expect(button).toBeDisabled());
      // A browser moves the focus off a control that becomes disabled (to the
      // page itself). jsdom keeps it there, so another control stands in.
      act(() => screen.getByTestId("rule-search").focus());
      expect(button).not.toHaveFocus();
      await act(async () => refuse("not under %TEMP%"));
      await waitFor(() => expect(button).toBeEnabled());
      expect(button).toHaveFocus();
    });

    it("keeps the row when the back end refuses", async () => {
      api.addExclusion.mockRejectedValue("not under %TEMP%");
      const user = await openPaths();
      await user.click(screen.getByTestId("exclude-file-windows.temp-0"));

      await waitFor(() => expect(api.addExclusion).toHaveBeenCalled());
      expect(screen.getByTestId("exclude-file-windows.temp-0")).toBeInTheDocument();
    });

    /// Excluding a rule's own root would empty the rule while its checkbox
    /// still read as on. The back end refuses with a stable code; the window
    /// is what turns that into advice in the user's language.
    it("turns the rule-root refusal into its own message, not the raw code", async () => {
      api.addExclusion.mockRejectedValue("exclusion-is-rule-root");
      const user = await openPaths();
      await user.click(screen.getByTestId("exclude-folder-windows.temp-0"));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          "This folder is the rule\u2019s own root: uncheck the rule instead of excluding it.",
        ),
      );
      // The row stays: nothing was excluded.
      expect(screen.getByTestId("exclude-folder-windows.temp-0")).toBeInTheDocument();
    });

    it("uses the fresh generation and new index after analyzing again", async () => {
      const user = await openPaths();
      await user.click(screen.getByTestId("exclude-file-windows.temp-0"));
      await waitFor(() => expect(screen.queryByTestId("total-bytes")).toBeNull());
      api.scan.mockResolvedValue([{ ...TWO_PATHS[0], file_count: 1, total_bytes: 1024,
        paths: [TWO_PATHS[0].paths[1]] }]);
      await user.click(screen.getByRole("button", { name: /Analyze/ }));
      await user.click(await screen.findByTestId("toggle-paths-windows.temp"));
      expect(await screen.findByTestId("exclude-file-windows.temp-0")).toHaveAccessibleName(
        String.raw`Exclude C:\Users\T\AppData\Local\Temp\b.txt from Temporary files`,
      );
      await user.click(screen.getByTestId("exclude-file-windows.temp-0"));
      expect(api.addExclusion).toHaveBeenLastCalledWith("windows.temp", 0, "file", 2, false);
    });

    /// The confirmation was raised on the old total: once a row goes, it no
    /// longer says what Clean would do, and its Confirm button must not stay
    /// reachable while the exclusion is still being written.
    it("steps the confirmation back when a file is excluded", async () => {
      const user = await openPaths();
      await user.click(screen.getByRole("button", { name: /^Clean/ }));
      await screen.findByTestId("confirm-clean");

      await user.click(screen.getByTestId("exclude-file-windows.temp-0"));

      expect(screen.queryByTestId("confirm-clean")).toBeNull();
      expect(api.clean).not.toHaveBeenCalled();
    });

    /// One call at a time: a second Exclude, an Analyze or a Clean started
    /// while an exclusion is still being written is refused, so a Clean can
    /// never load the store a moment before the file it protects lands in it.
    it("refuses other calls while an exclusion is in flight", async () => {
      let finish: (value: unknown) => void = () => {};
      api.addExclusion.mockImplementation(
        () => new Promise((resolve) => { finish = resolve; }),
      );
      const user = await openPaths();
      expect(api.scan).toHaveBeenCalledTimes(1);

      await user.click(screen.getByTestId("exclude-file-windows.temp-0"));
      await user.click(screen.getByTestId("exclude-file-windows.temp-1"));
      await user.click(screen.getByRole("button", { name: /Analyze/ }));

      expect(api.addExclusion).toHaveBeenCalledTimes(1);
      expect(api.scan).toHaveBeenCalledTimes(1);

      await act(async () => {
        finish({
          rule_id: "windows.temp",
          rule_label: "Temporary files",
          pattern: String.raw`%TEMP%\a.txt`,
          added: "2026-09-12",
          orphaned: false,
        });
      });
      // The exclusion invalidated the preview: the next one needs a fresh
      // Analyze, which is available again.
      expect(screen.queryByTestId("exclude-file-windows.temp-1")).toBeNull();
      expect(screen.getByRole("button", { name: /Analyze/ })).toBeEnabled();
      expect(api.addExclusion).toHaveBeenCalledTimes(1);
    });

    /// During a scan the back end rewrites the list the indices point into:
    /// an Exclude pressed from the keyboard then could name another file.
    /// The whole list is disabled, not just out of the pointer's reach, and
    /// the paths of the previous analysis are gone with its results.
    it("disables the checkboxes and drops the Exclude buttons while an analysis runs", async () => {
      const user = await openPaths();
      let release: (results: unknown[]) => void = () => {};
      api.scan.mockImplementation(
        () => new Promise((resolve) => { release = resolve as typeof release; }),
      );

      await user.click(screen.getByRole("button", { name: /Analyze/ }));

      expect(screen.getByTestId("rule-list")).toHaveAttribute("aria-busy", "true");
      expect(screen.getByRole("checkbox", { name: "Temporary files" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(screen.queryByTestId("exclude-file-windows.temp-0")).toBeNull();
      expect(screen.queryByTestId("exclude-folder-windows.temp-1")).toBeNull();
      expect(screen.getByTestId("toggle-category-System")).toBeDisabled();
      // Clicking the label text does not toggle the rule either.
      await user.click(screen.getByText("Temporary files"));
      expect(screen.getByRole("checkbox", { name: "Temporary files" })).toBeChecked();

      await act(async () => release(TWO_PATHS));
      expect(screen.getByTestId("rule-list")).toHaveAttribute("aria-busy", "false");
      // The list stayed open: it reloads the new analysis's paths, enabled.
      expect(await screen.findByTestId("exclude-file-windows.temp-0")).toBeEnabled();
    });

  });

  it("applies presets without selecting the recycle bin or unavailable rules", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([
      ...RULES, RECYCLE_BIN,
      { id: "optional.cache", category: "System", label: "Optional cache", kind: "files", risk: "low", default_checked: false },
      { id: "recent", category: "System", label: "Recent items", kind: "files", risk: "medium", default_checked: false },
      { id: "unavailable", category: "System", label: "Unavailable cache", kind: "files", risk: "low", default_checked: true, unavailable_reason: "missing" },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByLabelText("Recycle Bin"));
    await user.click(screen.getByLabelText("Recent items"));
    await user.click(screen.getByRole("button", { name: "Low-risk files only" }));
    expect(screen.getByLabelText("Optional cache")).toBeChecked();
    expect(screen.getByLabelText("Recycle Bin")).not.toBeChecked();
    expect(screen.getByLabelText("Recent items")).not.toBeChecked();
    expect(screen.getByLabelText("Unavailable cache")).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Recommended" }));
    expect(screen.getByLabelText("Temporary files")).toBeChecked();
    expect(screen.getByLabelText("Optional cache")).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Deselect all" }));
    expect(screen.getByTestId("selection-count")).toHaveTextContent("0 rules selected");
  });

  it("selects only the visible category rules and invalidates an old confirmation", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: "Analyze" }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    expect(screen.getByTestId("confirm-clean")).toBeInTheDocument();
    await user.click(screen.getByLabelText("Select visible rules in System"));
    expect(screen.getByLabelText("Temporary files")).not.toBeChecked();
    expect(screen.getByLabelText("Microsoft Edge cache")).toBeChecked();
    expect(screen.queryByTestId("confirm-clean")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Show rules"), "selected");
    expect(screen.queryByLabelText("Temporary files")).toBeNull();
    expect(screen.getByLabelText("Microsoft Edge cache")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(screen.getByLabelText("Temporary files")).toBeInTheDocument();
  });

  it("keeps the cleanup selection when filtering to rules with reclaimable bytes", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 0, total_bytes: 0, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: "Analyze" }));
    await screen.findByTestId("total-bytes");
    await user.selectOptions(screen.getByLabelText("Show rules"), "reclaimable");
    expect(screen.queryByLabelText("Temporary files")).toBeNull();
    expect(screen.getByTestId("selection-count")).toHaveTextContent("2 rules selected");
    expect(screen.getByTestId("total-bytes")).toHaveTextContent("1 KB");
  });

  it("blocks analysis and cleanup until a pending exclusion has been saved", async () => {
    const user = userEvent.setup();
    const onBusyChange = vi.fn();
    let finish!: (value: unknown) => void;
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 2048, paths: ["C:\\Users\\T\\AppData\\Local\\Temp\\a.txt"], skipped: 0 },
    ]);
    api.addExclusion.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<CleanPanel onBusyChange={onBusyChange} />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: "Analyze" }));
    await user.click(await screen.findByTestId("toggle-paths-windows.temp"));
    await user.click(screen.getByTestId("exclude-file-windows.temp-0"));
    expect(screen.getByRole("button", { name: "Analyze" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^Clean/ })).toBeDisabled();
    expect(screen.getByTestId("exclude-folder-windows.temp-0")).toBeDisabled();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    await act(async () => { finish({ pattern: "%TEMP%\\a.txt" }); });
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(screen.getByRole("button", { name: "Analyze" })).toBeEnabled();
    expect(api.clean).not.toHaveBeenCalled();
  });

  it("disables rule selection and keyboard exclusion actions during cleanup", async () => {
    const user = userEvent.setup();
    let finish!: (value: unknown) => void;
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 2048, paths: ["C:\\Users\\T\\AppData\\Local\\Temp\\a.txt"], skipped: 0 },
    ]);
    api.clean.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: "Analyze" }));
    await user.click(await screen.findByTestId("toggle-paths-windows.temp"));
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await clickConfirm(user);
    expect(screen.getByLabelText("Temporary files")).toHaveAttribute("aria-disabled", "true");
    const exclude = screen.getByTestId("exclude-file-windows.temp-0");
    expect(exclude).toBeDisabled();
    exclude.focus();
    await user.keyboard("{Enter} ");
    expect(api.addExclusion).not.toHaveBeenCalled();
    await act(async () => { finish({ freed_bytes: 2048, deleted: 1, skipped: [] }); });
  });

  it("disables the Clean button before any scan", async () => {
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    expect(screen.getByRole("button", { name: /^Clean/ })).toBeDisabled();
  });

  it("cleans with the chosen mode and shows the report", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 0, total_bytes: 0, paths: [], skipped: 0 },
    ]);
    api.clean.mockResolvedValue({
      freed_bytes: 2048,
      deleted: 2,
      skipped: [
        {
          path: String.raw`C:\Users\T\AppData\Local\Temp\lock.tmp`,
          reason: "file in use",
          code: "in-use",
        },
      ],
    });
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");

    await user.selectOptions(screen.getByLabelText("Deletion mode"), "permanent");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await clickConfirm(user);

    await waitFor(() =>
      expect(api.clean).toHaveBeenCalledWith(["windows.temp", "edge.cache"], "permanent", 1, expect.any(String))
    );
    const report = await screen.findByTestId("clean-report");
    expect(report).toHaveTextContent("2 KB");
    expect(report).toHaveTextContent("2");
    // The code translated, never the raw message.
    expect(report).toHaveTextContent("File in use or locked");
  });

  it("reports recycled bytes as still on disk, separate from permanent removal", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([{ rule_id: "windows.temp", file_count: 3, total_bytes: 5120, paths: [], skipped: 0 }]);
    api.clean.mockResolvedValue({ freed_bytes: 1024, recycled_bytes: 4096, deleted: 3, skipped: [] });
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await clickConfirm(user);
    const report = await screen.findByTestId("clean-report");
    expect(report).toHaveTextContent("1 KB permanently removed");
    expect(report).toHaveTextContent("4 KB sent to the Recycle Bin (still on disk)");
    expect(report).not.toHaveTextContent("5 KB permanently removed");
    expect(screen.getByTestId("scan-announcement")).toHaveTextContent("5 KB processed, 3 files processed");
    expect(toast.success).toHaveBeenCalledWith("Cleaned: 5 KB processed");
  });

  it("says a cleanup had nothing to process instead of congratulating on 0 B", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([{ rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 }]);
    api.clean.mockResolvedValue({ freed_bytes: 0, recycled_bytes: 0, deleted: 0, skipped: [] });
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await clickConfirm(user);
    await screen.findByTestId("clean-report");
    expect(toast.success).toHaveBeenCalledWith("Cleanup complete: no file needed processing.");
    expect(toast.success).not.toHaveBeenCalledWith(expect.stringContaining("0 B"));
  });

  it("lists a path skipped twice as two rows", async () => {
    const user = userEvent.setup();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const path = String.raw`C:\Users\T\AppData\Local\Temp\lock.tmp`;
    api.scan.mockResolvedValue([{ rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 }]);
    api.clean.mockResolvedValue({
      freed_bytes: 0,
      deleted: 0,
      skipped: [
        { path, reason: "file in use", code: "in-use" },
        { path, reason: "access denied", code: "access-denied" },
      ],
    });
    try {
      render(<CleanPanel />);
      await screen.findByLabelText("Temporary files");
      await user.click(screen.getByRole("button", { name: /Analyze/ }));
      await screen.findByTestId("total-bytes");
      await user.click(screen.getByRole("button", { name: /^Clean/ }));
      await clickConfirm(user);
      const report = await screen.findByTestId("clean-report");
      const rows = within(report).getAllByText((_, node) => node?.tagName === "LI" && node.textContent?.startsWith(path) === true);
      expect(rows.map((row) => row.getAttribute("title"))).toEqual(["file in use", "access denied"]);
      // React reports colliding keys through console.error.
      expect(consoleError.mock.calls.flat().join(" ")).not.toMatch(/same key/);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("copies the report as text to the clipboard", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 0, total_bytes: 0, paths: [], skipped: 0 },
    ]);
    api.clean.mockResolvedValue({
      freed_bytes: 2048,
      deleted: 2,
      skipped: [
        {
          path: String.raw`C:\Users\T\AppData\Local\Temp\lock.tmp`,
          reason: "file in use",
          code: "in-use",
        },
      ],
    });
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await clickConfirm(user);
    await screen.findByTestId("clean-report");

    await user.click(screen.getByTestId("copy-report"));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0][0] as string;
    expect(text).toContain("WinCleaner");
    expect(text).toContain("Temporary files — 2 files measured, 2 KB");
    expect(text).toContain("Total: 2 files processed, 2 KB permanently removed");
    expect(text).toContain("File in use or locked");
  });

  /// The footer used to render `mode.autoHelp` whatever was selected, so
  /// picking Permanent still read "recycle bin for the rest".
  it("shows the help text of the selected deletion mode", async () => {
    const user = userEvent.setup();
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    const help = screen.getByTestId("mode-help");
    expect(help).toHaveTextContent("Auto: permanent deletion for low-risk items");

    await user.selectOptions(screen.getByLabelText("Deletion mode"), "trash");
    expect(help).toHaveTextContent("everything goes to the bin and stays recoverable");

    await user.selectOptions(screen.getByLabelText("Deletion mode"), "permanent");
    expect(help).toHaveTextContent("Nothing is recoverable");
    expect(help).not.toHaveTextContent("Auto:");
  });

  it("defaults to the auto mode", async () => {
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    expect(screen.getByLabelText("Deletion mode")).toHaveValue("auto");
  });

  it("shows the banner when a targeted browser has a window open", async () => {
    api.runningBrowsers.mockResolvedValue([
      { process: "msedge.exe", name: "Microsoft Edge", processes: 3, has_window: true },
    ]);
    render(<CleanPanel />);
    expect(await screen.findByTestId("browser-warning")).toHaveTextContent(
      "Microsoft Edge is open: its cache files in use will be skipped. Close it for a complete cleanup."
    );
  });

  it("warns about background processes when the browser has no window left", async () => {
    api.runningBrowsers.mockResolvedValue([
      { process: "chrome.exe", name: "Google Chrome", processes: 9, has_window: false },
    ]);
    render(<CleanPanel />);
    expect(await screen.findByTestId("browser-warning")).toHaveTextContent(
      "Google Chrome is still running in the background (9 processes): quit it from the notification area, or its cache files in use will be skipped."
    );
  });

  it("offers to close a browser that has a window open, never to force it first", async () => {
    api.runningBrowsers.mockResolvedValue([
      { process: "msedge.exe", name: "Microsoft Edge", processes: 3, has_window: true },
    ]);
    render(<CleanPanel />);
    await screen.findByTestId("browser-warning");
    expect(screen.getByRole("button", { name: "Close Microsoft Edge" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Quit Microsoft Edge" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Force Microsoft Edge to quit" })).toBeNull();
  });

  it("names what force-closing costs before quitting a background browser", async () => {
    const user = userEvent.setup();
    api.runningBrowsers.mockResolvedValue([
      { process: "chrome.exe", name: "Google Chrome", processes: 9, has_window: false },
    ]);
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Quit Google Chrome" }));

    expect(screen.getByTestId("confirm-quit")).toHaveTextContent(
      "Google Chrome will be force-closed. Nothing is open on screen, but Google Chrome may offer to restore its session next time it starts."
    );
    expect(api.quitBrowser).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("confirm-quit")).toBeNull();
  });

  it("stops the browser by process name and re-reads the banner", async () => {
    const user = userEvent.setup();
    api.runningBrowsers
      .mockResolvedValueOnce([
        { process: "chrome.exe", name: "Google Chrome", processes: 9, has_window: false },
      ])
      .mockResolvedValue([]);
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Quit Google Chrome" }));
    await user.click(screen.getByRole("button", { name: "Quit Google Chrome" }));

    expect(api.quitBrowser).toHaveBeenCalledWith("chrome.exe", false);
    expect(toast.success).toHaveBeenCalledWith("Google Chrome stopped (9 processes)");
    await waitFor(() => expect(screen.queryByTestId("browser-warning")).toBeNull());
  });

  it("announces the quit confirmation as a live region", async () => {
    const user = userEvent.setup();
    api.runningBrowsers.mockResolvedValue([
      { process: "chrome.exe", name: "Google Chrome", processes: 9, has_window: false },
    ]);
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Quit Google Chrome" }));

    const confirm = screen.getByTestId("confirm-quit");
    expect(confirm).toHaveAttribute("role", "status");
    expect(confirm).toHaveFocus();
  });

  it("moves the focus to Analyze once the browser is gone", async () => {
    const user = userEvent.setup();
    api.runningBrowsers
      .mockResolvedValueOnce([
        { process: "chrome.exe", name: "Google Chrome", processes: 9, has_window: false },
      ])
      .mockResolvedValue([]);
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Quit Google Chrome" }));
    await user.click(screen.getByRole("button", { name: "Quit Google Chrome" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Analyze" })).toHaveFocus()
    );
  });

  it("puts the focus back on the Quit button when the quit failed", async () => {
    const user = userEvent.setup();
    api.runningBrowsers.mockResolvedValue([
      { process: "chrome.exe", name: "Google Chrome", processes: 9, has_window: false },
    ]);
    api.quitBrowser.mockRejectedValue("browser-has-window");
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Quit Google Chrome" }));
    await user.click(screen.getByRole("button", { name: "Quit Google Chrome" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Quit Google Chrome" })).toHaveFocus()
    );
  });

  it("says so when a window appeared between the banner and the click", async () => {
    const user = userEvent.setup();
    api.runningBrowsers.mockResolvedValue([
      { process: "chrome.exe", name: "Google Chrome", processes: 9, has_window: false },
    ]);
    api.quitBrowser.mockRejectedValue("browser-has-window");
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Quit Google Chrome" }));
    await user.click(screen.getByRole("button", { name: "Quit Google Chrome" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Google Chrome has just opened a window: close it yourself instead."
      )
    );
  });

  const openChrome = {
    process: "chrome.exe",
    name: "Google Chrome",
    processes: 12,
    has_window: true,
  };

  it("says what closing does before asking the browser's windows to close", async () => {
    const user = userEvent.setup();
    api.runningBrowsers.mockResolvedValue([openChrome]);
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Close Google Chrome" }));

    expect(screen.getByTestId("confirm-quit")).toHaveTextContent(
      "Google Chrome will be asked to close its windows, as if you clicked their ×. A page with unsaved changes may ask you first."
    );
    expect(screen.getByTestId("confirm-quit")).toHaveFocus();
    expect(api.closeBrowser).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("confirm-quit")).toBeNull();
    expect(screen.getByRole("button", { name: "Close Google Chrome" })).toHaveFocus();
  });

  it("closes the browser by process name, re-reads the banner and moves on to Analyze", async () => {
    const user = userEvent.setup();
    api.runningBrowsers.mockResolvedValueOnce([openChrome]).mockResolvedValue([]);
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Close Google Chrome" }));
    await user.click(
      within(screen.getByTestId("confirm-quit")).getByRole("button", { name: "Close Google Chrome" })
    );

    expect(api.closeBrowser).toHaveBeenCalledWith("chrome.exe");
    expect(api.quitBrowser).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId("browser-warning")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Google Chrome closed");
    expect(screen.getByRole("button", { name: "Analyze" })).toHaveFocus();
  });

  it("hands over to the Quit button when the browser stays in the background", async () => {
    const user = userEvent.setup();
    api.runningBrowsers
      .mockResolvedValueOnce([openChrome])
      .mockResolvedValue([{ ...openChrome, processes: 6, has_window: false }]);
    api.closeBrowser.mockResolvedValue("background");
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Close Google Chrome" }));
    await user.click(
      within(screen.getByTestId("confirm-quit")).getByRole("button", { name: "Close Google Chrome" })
    );

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Quit Google Chrome" })).toHaveFocus()
    );
    expect(toast.info).toHaveBeenCalledWith(
      "Google Chrome closed its windows but is still running in the background."
    );
    expect(screen.getByTestId("browser-warning")).toHaveTextContent(
      "Google Chrome is still running in the background (6 processes)"
    );
  });

  it("offers the forced quit, behind its own confirmation, once a close left a window", async () => {
    const user = userEvent.setup();
    api.runningBrowsers
      .mockResolvedValueOnce([openChrome])
      .mockResolvedValueOnce([openChrome])
      .mockResolvedValue([]);
    api.closeBrowser.mockResolvedValue("still-open");
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Close Google Chrome" }));
    await user.click(
      within(screen.getByTestId("confirm-quit")).getByRole("button", { name: "Close Google Chrome" })
    );

    const force = await screen.findByRole("button", { name: "Force Google Chrome to quit" });
    await waitFor(() => expect(force).toHaveFocus());
    expect(toast.warning).toHaveBeenCalledWith(
      "Google Chrome is still open: it may be waiting for an answer in its window. You can now force it to quit."
    );
    // The gentle close stays on offer next to it.
    expect(screen.getByRole("button", { name: "Close Google Chrome" })).toBeInTheDocument();
    expect(api.quitBrowser).not.toHaveBeenCalled();

    await user.click(force);
    expect(screen.getByTestId("confirm-quit")).toHaveTextContent(
      "Google Chrome will be force-closed with its windows open: anything not saved in them is lost."
    );
    expect(api.quitBrowser).not.toHaveBeenCalled();
    await user.click(
      within(screen.getByTestId("confirm-quit")).getByRole("button", {
        name: "Force Google Chrome to quit",
      })
    );

    expect(api.quitBrowser).toHaveBeenCalledWith("chrome.exe", true);
    await waitFor(() => expect(screen.queryByTestId("browser-warning")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Google Chrome stopped (9 processes)");
  });

  it("forgets the forced quit once the browser no longer shows a window", async () => {
    const user = userEvent.setup();
    api.runningBrowsers
      .mockResolvedValueOnce([openChrome])
      .mockResolvedValueOnce([openChrome])
      .mockResolvedValueOnce([])
      .mockResolvedValue([openChrome]);
    api.closeBrowser.mockResolvedValue("still-open");
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Close Google Chrome" }));
    await user.click(
      within(screen.getByTestId("confirm-quit")).getByRole("button", { name: "Close Google Chrome" })
    );
    await screen.findByRole("button", { name: "Force Google Chrome to quit" });

    // The user answered the browser's own question and it closed; it is
    // opened again later. Its next close must start gently again.
    await user.click(screen.getByRole("button", { name: "Analyze" }));
    await waitFor(() => expect(screen.queryByTestId("browser-warning")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Analyze" }));
    await screen.findByRole("button", { name: "Close Google Chrome" });
    expect(screen.queryByRole("button", { name: "Force Google Chrome to quit" })).toBeNull();
  });

  it("says so when the browser could not be asked to close", async () => {
    const user = userEvent.setup();
    api.runningBrowsers.mockResolvedValue([openChrome]);
    api.closeBrowser.mockRejectedValue("unknown-browser");
    render(<CleanPanel />);
    await user.click(await screen.findByRole("button", { name: "Close Google Chrome" }));
    await user.click(
      within(screen.getByTestId("confirm-quit")).getByRole("button", { name: "Close Google Chrome" })
    );

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Google Chrome could not be closed.")
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Close Google Chrome" })).toHaveFocus()
    );
    expect(screen.queryByRole("button", { name: "Force Google Chrome to quit" })).toBeNull();
  });

  it("does not show the banner when no browser is open", async () => {
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    expect(screen.queryByTestId("browser-warning")).toBeNull();
  });

  it("re-checks running browsers when Analyze is clicked", async () => {
    const user = userEvent.setup();
    api.runningBrowsers
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { process: "chrome.exe", name: "Google Chrome", processes: 9, has_window: false },
      ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    expect(screen.queryByTestId("browser-warning")).toBeNull();

    await user.click(screen.getByRole("button", { name: /Analyze/ }));

    expect(await screen.findByTestId("browser-warning")).toHaveTextContent(
      "Google Chrome is still running in the background"
    );
    expect(api.runningBrowsers).toHaveBeenCalledTimes(2);
  });

  it("shows the rule loading error", async () => {
    api.listRules.mockRejectedValue("rules.toml is invalid: bad risk");
    render(<CleanPanel />);
    expect(await screen.findByTestId("rules-error")).toHaveTextContent("rules.toml is invalid");
  });

  it("the Retry button reloads the rules", async () => {
    const user = userEvent.setup();
    api.listRules.mockRejectedValueOnce("rules.toml is invalid: bad risk");
    render(<CleanPanel />);
    await screen.findByTestId("rules-error");

    api.listRules.mockResolvedValue(RULES);
    await user.click(screen.getByRole("button", { name: /Retry/ }));

    expect(await screen.findByLabelText("Temporary files")).toBeInTheDocument();
    expect(screen.queryByTestId("rules-error")).toBeNull();
  });

  describe("a failed Analyze or Clean", () => {
    const MEASURED = [
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
    ];

    async function analyzed() {
      const user = userEvent.setup();
      api.scan.mockResolvedValue(MEASURED);
      render(<CleanPanel />);
      await screen.findByLabelText("Temporary files");
      await user.click(screen.getByRole("button", { name: /Analyze/ }));
      await screen.findByTestId("total-bytes");
      return user;
    }

    /// It used to land in the rules-error screen: "Could not load the rules",
    /// the list gone, and a Retry that threw the selection away. The previous
    /// results are dropped when the new Analyze starts (the back end
    /// invalidates them too), so the alert does not claim to show them.
    it("keeps the list and the selection under an alert of its own", async () => {
      const user = await analyzed();
      await user.click(screen.getByLabelText("Microsoft Edge cache"));
      api.scan.mockRejectedValue("exclusions.toml is not a valid exclusions file");

      await user.click(screen.getByRole("button", { name: /Analyze/ }));

      const alert = await screen.findByTestId("operation-error");
      expect(alert).toHaveAttribute("role", "alert");
      expect(alert).toHaveTextContent("The analysis could not be completed.");
      expect(alert).not.toHaveTextContent("still those of the previous analysis");
      expect(alert).toHaveTextContent("exclusions.toml is not a valid exclusions file");
      expect(screen.queryByTestId("rules-error")).toBeNull();
      expect(screen.queryByText("Could not load the rules.")).toBeNull();
      // The list and the selection are still there; the old figures are not.
      expect(screen.queryByTestId("total-bytes")).toBeNull();
      expect(screen.queryByTestId("result-edge.cache")).toBeNull();
      expect(screen.getByLabelText("Microsoft Edge cache")).not.toBeChecked();
      expect(screen.getByLabelText("Temporary files")).toBeChecked();
    });

    it("clears the alert on the next Analyze", async () => {
      const user = await analyzed();
      api.scan.mockRejectedValueOnce("boom");
      await user.click(screen.getByRole("button", { name: /Analyze/ }));
      await screen.findByTestId("operation-error");

      await user.click(screen.getByRole("button", { name: /Analyze/ }));

      await waitFor(() => expect(screen.queryByTestId("operation-error")).toBeNull());
      expect(api.scan).toHaveBeenCalledTimes(3);
    });

    /// The front end cannot tell how far a failed clean got: it says files
    /// may already be gone, and drops the results so the next Clean needs a
    /// new Analyze.
    it("warns that files may already be gone when a clean fails", async () => {
      const user = await analyzed();
      api.clean.mockRejectedValue("the cleanup task panicked");
      await user.click(screen.getByRole("button", { name: /^Clean/ }));
      await clickConfirm(user);

      const alert = await screen.findByTestId("operation-error");
      expect(alert).toHaveTextContent(
        "The cleanup did not complete. Some files may already have been removed: analyze again before cleaning.",
      );
      expect(alert).toHaveTextContent("the cleanup task panicked");
      expect(screen.queryByTestId("rules-error")).toBeNull();
      expect(screen.queryByTestId("clean-report")).toBeNull();
      expect(screen.queryByTestId("total-bytes")).toBeNull();
      expect(screen.getByLabelText("Temporary files")).toBeChecked();

      // A new Analyze, then a new Clean, starts afresh.
      api.clean.mockResolvedValue({ freed_bytes: 3072, deleted: 3, skipped: [] });
      await user.click(screen.getByRole("button", { name: /Analyze/ }));
      await screen.findByTestId("total-bytes");
      await user.click(screen.getByRole("button", { name: /^Clean/ }));
      await clickConfirm(user);
      await screen.findByTestId("clean-report");
      expect(screen.queryByTestId("operation-error")).toBeNull();
    });

    /// A refusal for a busy engine happens before anything is touched: the
    /// clean can say nothing was deleted, in the user's language.
    it("says nothing was deleted when the engine refused a busy clean", async () => {
      const user = await analyzed();
      api.clean.mockRejectedValue("operation-in-progress");
      await user.click(screen.getByRole("button", { name: /^Clean/ }));
      await clickConfirm(user);

      const alert = await screen.findByTestId("operation-error");
      expect(alert).toHaveTextContent("The cleanup did not start");
      expect(alert).toHaveTextContent("Nothing was deleted");
      expect(alert).not.toHaveTextContent("may already have been removed");
    });

    it("explains a refused Analyze in French", async () => {
      window.localStorage.setItem(LANGUAGE_KEY, "fr");
      try {
        const user = userEvent.setup();
        api.scan.mockRejectedValue("operation-in-progress");
        render(
          <I18nProvider>
            <CleanPanel />
          </I18nProvider>,
        );
        await screen.findByLabelText("Fichiers temporaires");
        await user.click(screen.getByRole("button", { name: /Analyser/ }));

        const alert = await screen.findByTestId("operation-error");
        expect(alert).toHaveTextContent(
          "L’analyse n’a pas démarré : une autre opération est encore en cours.",
        );
        // No previous analysis: nothing to say about older figures.
        expect(alert).not.toHaveTextContent("analyse précédente");
      } finally {
        window.localStorage.removeItem(LANGUAGE_KEY);
      }
    });
  });

  it("explains the auto mode under the selector", async () => {
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    expect(screen.getByTestId("mode-help")).toHaveTextContent(
      /Auto.*permanent deletion.*low-risk.*recycle bin/s
    );
  });

  it("warns that emptied directories go in every mode", async () => {
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    expect(screen.getByTestId("empty-dirs-note")).toHaveTextContent(/whatever the mode/);
  });

  it("invites closing installers before cleaning the temporary folder", async () => {
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    expect(
      screen.getByText(/Close any running installers before cleaning/)
    ).toBeInTheDocument();
  });

  it("flags that the Recycle Bin rule acts on every volume", async () => {
    api.listRules.mockResolvedValue([...RULES, RECYCLE_BIN]);
    render(<CleanPanel />);
    expect(await screen.findByTestId("note-windows.recycle-bin")).toHaveTextContent(
      "all volumes"
    );
    expect(
      screen.getByText(/Empties the recycle bin of every volume/)
    ).toBeInTheDocument();
    // The "files" rules do not carry that note.
    expect(screen.queryByTestId("note-windows.temp")).toBeNull();
  });

  it("does not check the Recycle Bin rule by default", async () => {
    api.listRules.mockResolvedValue([...RULES, RECYCLE_BIN]);
    render(<CleanPanel />);
    expect(await screen.findByLabelText("Recycle Bin")).not.toBeChecked();
    expect(screen.getByLabelText("Temporary files")).toBeChecked();
  });

  /// Its "scan" is the read-only `SHQueryRecycleBinW`: measuring it costs
  /// nothing and it stays unchecked, so Clean will not empty it.
  it("measures the rules unchecked by default, including the Recycle Bin", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, RECYCLE_BIN]);
    render(<CleanPanel />);
    expect(await screen.findByLabelText("Recycle Bin")).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() =>
      expect(api.scan).toHaveBeenCalledWith([
        "windows.temp",
        "edge.cache",
        "windows.recycle-bin",
      ], expect.any(String))
    );
  });

  it("announces that the Recycle Bin is emptied first when it is checked", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, RECYCLE_BIN]);
    render(<CleanPanel />);
    await screen.findByLabelText("Recycle Bin");
    expect(screen.queryByTestId("recycle-order-note")).toBeNull();
    await user.click(screen.getByLabelText("Recycle Bin"));
    expect(screen.getByTestId("recycle-order-note")).toHaveTextContent(/emptied first/);
  });

  /// The badges and notes of a row are read with its checkbox, not left for
  /// the eye alone.
  it("describes each rule checkbox with the notes of its row", async () => {
    api.listRules.mockResolvedValue([
      ...RULES,
      RECYCLE_BIN,
      { id: "app.cache", category: "Applications", label: "App cache", risk: "medium", kind: "files", default_checked: false, note: "Closes the app's session." },
      {
        id: "gone.cache", category: "Browsers", label: "Gone cache", risk: "low", kind: "files", default_checked: false,
        unavailable_reason: "environment variable %LOCALAPPDATA% is not defined",
        unavailable_code: "variable-missing", unavailable_var: "LOCALAPPDATA",
      },
    ]);
    const user = userEvent.setup();
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByTestId("toggle-category-Applications"));

    expect(screen.getByLabelText("Recycle Bin")).toHaveAccessibleDescription(
      /^all volumes Empties the recycle bin of every volume/,
    );
    expect(screen.getByLabelText("App cache")).toHaveAccessibleDescription(
      "medium risk Closes the app's session.",
    );
    expect(screen.getByLabelText("Gone cache")).toHaveAccessibleDescription(
      "Unavailable on this machine: the %LOCALAPPDATA% environment variable is not defined.",
    );
    expect(screen.getByLabelText("Temporary files")).toHaveAccessibleDescription(
      "Close any running installers before cleaning.",
    );
    expect(screen.getByLabelText("Microsoft Edge cache")).not.toHaveAttribute("aria-describedby");
  });

  it("greys out an unavailable rule and shows the reason", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([
      {
        ...RULES[0],
        default_checked: false,
        unavailable_reason: String.raw`path "%TEMP%\**\*" is outside the user profile`,
        unavailable_code: "outside-profile",
        unavailable_var: "TEMP",
      },
      RULES[1],
    ]);
    render(<CleanPanel />);
    const checkbox = await screen.findByLabelText("Temporary files");
    expect(checkbox).toHaveAttribute("aria-disabled", "true");
    expect(checkbox).not.toBeChecked();
    const reason = screen.getByTestId("unavailable-windows.temp");
    expect(reason).toHaveTextContent(
      "Unavailable on this machine: %TEMP% points outside your user profile."
    );
    // The back end's English stays one hover away, for a bug report.
    expect(reason).toHaveAttribute(
      "title",
      String.raw`path "%TEMP%\**\*" is outside the user profile`,
    );

    // It is never sent to the back end, even by clicking the row.
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledWith(["edge.cache"], expect.any(String)));
  });

  it("asks for confirmation before cleaning", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));

    // Nothing is gone until the confirmation is given.
    expect(api.clean).not.toHaveBeenCalled();
    const confirmation = await screen.findByTestId("confirm-clean");
    expect(confirmation).toHaveTextContent("2 KB");
    expect(confirmation).toHaveTextContent(/Auto/);
    expect(confirmation).toHaveTextContent(/Temporary files/);

    await clickConfirm(user);
    await waitFor(() => expect(api.clean).toHaveBeenCalled());
  });

  /// Clean and Confirm take the same slot in the footer: a double-click on
  /// Clean used to confirm a cleanup nobody had read.
  it("does not let a double-click on Clean confirm the cleanup", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");

    // A double-click as a browser dispatches it: the first click swaps the
    // footer, the second lands on what is now under the pointer.
    fireEvent.click(screen.getByRole("button", { name: /^Clean/ }), { detail: 1 });
    const confirm = await screen.findByRole("button", { name: /Confirm cleanup/ });
    fireEvent.click(confirm, { detail: 2 });
    // A second click the system counted as a new one, still within the delay.
    fireEvent.click(confirm, { detail: 1 });
    await act(async () => {});
    expect(api.clean).not.toHaveBeenCalled();
    expect(screen.getByTestId("confirm-clean")).toBeInTheDocument();

    // Read, then confirmed with a single click.
    await clickConfirm(user);
    await waitFor(() => expect(api.clean).toHaveBeenCalledTimes(1));
  });

  describe("the age of the analysis", () => {
    /// Only `Date` is faked: rendering and `userEvent` keep their real timers,
    /// and the clock moves only when a test says so.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      api.scan.mockResolvedValue([
        { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      ]);
    });

    async function analyze() {
      const user = userEvent.setup();
      await screen.findByLabelText("Temporary files");
      await user.click(screen.getByRole("button", { name: /Analyze/ }));
      await screen.findByTestId("total-bytes");
      return user;
    }

    it("is stated by the confirmation, and Confirm cleans under an hour", async () => {
      render(<CleanPanel />);
      const user = await analyze();
      vi.advanceTimersByTime(12 * 60_000);
      await user.click(screen.getByRole("button", { name: /^Clean/ }));

      const confirmation = await screen.findByTestId("confirm-clean");
      expect(screen.getByTestId("confirm-age")).toHaveTextContent("Analyzed 12 minutes ago.");
      expect(confirmation).toHaveAccessibleDescription(/Analyzed 12 minutes ago\./);
      await clickConfirm(user);
      await waitFor(() => expect(api.clean).toHaveBeenCalledTimes(1));
    });

    it("agrees with its count in French", async () => {
      window.localStorage.setItem(LANGUAGE_KEY, "fr");
      try {
        render(
          <I18nProvider>
            <CleanPanel />
          </I18nProvider>,
        );
        const user = userEvent.setup();
        await screen.findByLabelText("Fichiers temporaires");
        await user.click(screen.getByRole("button", { name: /Analyser/ }));
        await screen.findByTestId("total-bytes");
        vi.advanceTimersByTime(60_000);
        await user.click(screen.getByRole("button", { name: /^Nettoyer/ }));
        expect(await screen.findByTestId("confirm-age")).toHaveTextContent(
          "Analyse effectuée il y a 1 minute.",
        );
      } finally {
        window.localStorage.removeItem(LANGUAGE_KEY);
      }
    });

    it("past an hour, makes Clean ask for a new analysis and clean nothing", async () => {
      render(<CleanPanel />);
      const user = await analyze();
      vi.advanceTimersByTime(ANALYSIS_MAX_AGE_MS);
      await user.click(screen.getByRole("button", { name: /^Clean/ }));

      expect(screen.queryByTestId("confirm-clean")).toBeNull();
      const notice = await screen.findByTestId("stale-analysis");
      expect(notice).toHaveTextContent("more than an hour old");
      expect(notice).toHaveFocus();
      expect(api.clean).not.toHaveBeenCalled();

      // The notice offers the new analysis itself.
      const analyzeButtons = screen.getAllByRole("button", { name: "Analyze" });
      await user.click(analyzeButtons[analyzeButtons.length - 1]);
      await waitFor(() => expect(api.scan).toHaveBeenCalledTimes(2));
      await screen.findByTestId("total-bytes");
      expect(screen.queryByTestId("stale-analysis")).toBeNull();
      expect(api.clean).not.toHaveBeenCalled();
    });

    it("refuses Confirm when the hour passes while the confirmation is open", async () => {
      render(<CleanPanel />);
      const user = await analyze();
      vi.advanceTimersByTime(ANALYSIS_MAX_AGE_MS - 60_000);
      await user.click(screen.getByRole("button", { name: /^Clean/ }));
      expect(await screen.findByTestId("confirm-age")).toHaveTextContent("Analyzed 59 minutes ago.");

      vi.advanceTimersByTime(60_000);
      await clickConfirm(user);

      expect(api.clean).not.toHaveBeenCalled();
      expect(screen.queryByTestId("confirm-clean")).toBeNull();
      expect(await screen.findByTestId("stale-analysis")).toHaveFocus();
    });
  });

  it("cancelling the confirmation cleans nothing", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await user.click(await screen.findByRole("button", { name: /Cancel/ }));

    expect(api.clean).not.toHaveBeenCalled();
    expect(screen.queryByTestId("confirm-clean")).toBeNull();
    expect(screen.getByRole("button", { name: /^Clean/ })).toBeInTheDocument();
  });

  /// The confirmation appears at the bottom of a screen the user is not
  /// looking at: without the focus move, a keyboard user has to Tab through
  /// every rule to reach it, and a screen reader is told nothing at all.
  it("moves the focus to the confirmation when it appears", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));

    const confirmation = await screen.findByTestId("confirm-clean");
    expect(confirmation).toHaveFocus();
    // Cancel and Confirm are the next two tab stops, in that order.
    await user.tab();
    expect(screen.getByRole("button", { name: /Cancel/ })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: /Confirm cleanup/ })).toHaveFocus();
  });

  it("Escape cancels the confirmation and gives the Clean button its focus back", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await screen.findByTestId("confirm-clean");

    await user.keyboard("{Escape}");

    expect(api.clean).not.toHaveBeenCalled();
    expect(screen.queryByTestId("confirm-clean")).toBeNull();
    expect(screen.getByRole("button", { name: /^Clean/ })).toHaveFocus();
  });

  it("gives the Clean button its focus back when Cancel is used", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await user.click(await screen.findByRole("button", { name: /Cancel/ }));

    expect(screen.getByRole("button", { name: /^Clean/ })).toHaveFocus();
  });

  it("names what the confirmation is about to do", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));

    const confirmation = await screen.findByTestId("confirm-clean");
    expect(confirmation).toHaveAccessibleName("Clean 2 KB in Auto mode?");
    expect(confirmation).toHaveAccessibleDescription(/No way back/);
  });

  it("the confirmation lists the recycle bin as irreversible even in Recycle Bin mode", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, RECYCLE_BIN]);
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      { rule_id: "windows.recycle-bin", file_count: 1, total_bytes: 10, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await user.click(await screen.findByLabelText("Recycle Bin"));
    await user.selectOptions(screen.getByLabelText("Deletion mode"), "trash");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));

    const confirmation = await screen.findByTestId("confirm-clean");
    expect(confirmation).toHaveTextContent(/no way back/i);
    expect(confirmation).toHaveTextContent("Recycle Bin");
    // In Recycle Bin mode, temporary files stay recoverable.
    expect(confirmation).not.toHaveTextContent("Temporary files");
  });

  const APP_RULE = {
    id: "winapp2.7-zip",
    category: "Applications",
    label: "7-Zip",
    risk: "medium",
    kind: "files",
    default_checked: false,
    note: "This deletes the saved archive history.",
    unavailable_reason: null,
  };

  it("collapses the Applications category by default and expands it on demand", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, APP_RULE]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");

    // The category header is there with its count, the rows are not.
    expect(screen.getByText("Applications")).toBeInTheDocument();
    expect(screen.queryByLabelText("7-Zip")).toBeNull();

    await user.click(screen.getByTestId("toggle-category-Applications"));
    expect(await screen.findByLabelText("7-Zip")).toBeInTheDocument();
    // The categories that were never collapsed stay visible.
    expect(screen.getByLabelText("Temporary files")).toBeInTheDocument();
  });

  it("filters the rules by label across every category", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, APP_RULE]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");

    await user.type(screen.getByTestId("rule-search"), "zip");

    // A search reaches into the collapsed category: hiding a match would make
    // the search field lie.
    expect(await screen.findByLabelText("7-Zip")).toBeInTheDocument();
    expect(screen.queryByLabelText("Temporary files")).toBeNull();
    expect(screen.queryByText("System")).toBeNull();
  });

  it("shows the rule counts and credits Winapp2", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, APP_RULE]);
    render(<CleanPanel />);

    const summary = await screen.findByTestId("rules-summary");
    expect(summary).toHaveTextContent("10 built-in");
    expect(summary).toHaveTextContent("42");
    expect(summary).toHaveTextContent("1,200");

    await user.click(screen.getByTestId("toggle-category-Applications"));
    expect(await screen.findByTestId("winapp2-attribution")).toHaveTextContent(
      "Winapp2 (CC-BY-SA 4.0)"
    );
  });

  /// The credit must not stretch over the native rules of the category: a
  /// category holding only built-in rules carries no Winapp2 line.
  it("does not credit Winapp2 in a category holding no community rule", async () => {
    const user = userEvent.setup();
    const NATIVE_APP_RULE = {
      ...APP_RULE,
      id: "npm.cache",
      label: "npm cache",
      risk: "low",
      default_checked: true,
      note: null,
    };
    api.listRules.mockResolvedValue([...RULES, NATIVE_APP_RULE]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");

    await user.click(screen.getByTestId("toggle-category-Applications"));
    expect(await screen.findByLabelText("npm cache")).toBeInTheDocument();
    expect(screen.queryByTestId("winapp2-attribution")).toBeNull();
  });

  /// Folding and filtering are presentation: a rule the user ticked and then
  /// hid behind a search must still be analysed, otherwise the search field
  /// silently unselects rules.
  it("analyses a selected rule that the search filter hides", async () => {
    const user = userEvent.setup();
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");

    await user.type(screen.getByTestId("rule-search"), "Edge");
    expect(screen.queryByLabelText("Temporary files")).toBeNull();

    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() =>
      expect(api.scan).toHaveBeenCalledWith(["windows.temp", "edge.cache"], expect.any(String))
    );
  });

  it("shows the note carried by a rule", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, APP_RULE]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByTestId("toggle-category-Applications"));
    expect(await screen.findByTestId("warning-winapp2.7-zip")).toHaveTextContent(
      "saved archive history"
    );
  });

  it("does not check the Winapp2 rules by default", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, APP_RULE]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByTestId("toggle-category-Applications"));
    expect(await screen.findByLabelText("7-Zip")).not.toBeChecked();

    // Measured all the same, so the user can see what checking it would free.
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() =>
      expect(api.scan).toHaveBeenCalledWith([
        "windows.temp",
        "edge.cache",
        "winapp2.7-zip",
      ], expect.any(String))
    );
  });

  it("shows a message when the search matches nothing", async () => {
    const user = userEvent.setup();
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");

    await user.type(screen.getByTestId("rule-search"), "nothing matches this");

    expect(await screen.findByTestId("search-empty")).toHaveTextContent(
      "No rules match your search."
    );
  });

  it("sorts the rules by size when the toggle is on, and remembers it", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 4096, paths: [], skipped: 0 },
    ]);
    const { unmount } = render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");

    // Off by default, and only usable once there is something to sort.
    const sortBox = () => screen.getByRole("checkbox", { name: "Sort by size" });
    expect(sortBox()).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");

    await user.click(sortBox());
    // Browsers (4 KB) now comes before System (1 KB).
    const headings = within(screen.getByTestId("rule-list")).getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(["Browsers", "System"]);
    expect(window.localStorage.getItem("wincleaner.sortBySize")).toBe("1");

    unmount();
    render(<CleanPanel />);
    expect(await screen.findByRole("checkbox", { name: "Sort by size" })).toBeChecked();
  });

  /// The words next to the box used to be `aria-hidden` decoration: the box
  /// had a name, but clicking "Sort by size" itself did nothing.
  it("toggles the sort from its visible label, which is also its only name", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 4096, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");

    const box = screen.getByRole("checkbox", { name: "Sort by size" });
    expect(box).not.toHaveAttribute("aria-label");
    await user.click(screen.getByText("Sort by size"));
    expect(box).toBeChecked();
  });

  it("keeps the rules.toml order when the toggle is off", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 1, total_bytes: 4096, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");

    const headings = within(screen.getByTestId("rule-list")).getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(["System", "Browsers"]);
  });

  /// Every category header is a toggle, not only the ones folded by default:
  /// after a scan any of them may be folded, so the affordance must be there
  /// from the first render.
  it("makes every category header a real toggle button", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, APP_RULE]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");

    const system = screen.getByTestId("toggle-category-System");
    expect(system.tagName).toBe("BUTTON");
    expect(system).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("toggle-category-Applications")).toHaveAttribute(
      "aria-expanded",
      "false"
    );

    await user.click(system);
    expect(screen.getByTestId("toggle-category-System")).toHaveAttribute(
      "aria-expanded",
      "false"
    );
    expect(screen.queryByLabelText("Temporary files")).toBeNull();
  });

  it("shows a loading state while analysing", async () => {
    const user = userEvent.setup();
    let release: (results: unknown[]) => void = () => {};
    api.scan.mockImplementation(
      () => new Promise((resolve) => { release = resolve as typeof release; })
    );
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));

    expect(await screen.findByRole("button", { name: /Analyzing/ })).toBeDisabled();
    expect(screen.getByTestId("hero-status")).toHaveTextContent("Analyzing 2 rules");
    const list = screen.getByTestId("rule-list");
    expect(list.className).toContain("opacity-60");
    expect(list.className).toContain("pointer-events-none");

    release([]);
    await waitFor(() => expect(screen.queryByTestId("hero-status")).toBeNull());
  });

  /// The spinner said nothing about a walk that lasts ten to thirty seconds.
  /// The bar and the counter come from the events, not from a guess.
  it("draws the progress of the scan rule by rule", async () => {
    const user = userEvent.setup();
    let release: (results: unknown[]) => void = () => {};
    api.scan.mockImplementation(
      () => new Promise((resolve) => { release = resolve as typeof release; })
    );
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() => expect(api.onScanProgress).toHaveBeenCalled());
    // Before the first event the total is unknown: no value to read out.
    const bar = screen.getByRole("progressbar", { name: "Analyzing…" });
    expect(bar).not.toHaveAttribute("aria-valuenow");

    act(() =>
      emitProgress({ done: 1, total: 4, rule_id: "windows.temp", label: "Temporary files", total_bytes: 1024 })
    );
    expect(screen.getByTestId("scan-progress")).toHaveTextContent(
      "Analyzing 1 / 4 · Temporary files"
    );
    expect(screen.getByTestId("scan-progress-bar")).toHaveStyle({ width: "25%" });
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(bar).toHaveAttribute("aria-valuenow", "25");
    expect(screen.getByTestId("scan-progress-bytes")).toHaveTextContent("1 KB");

    act(() =>
      emitProgress({ done: 2, total: 4, rule_id: "edge.cache", label: "Microsoft Edge cache", total_bytes: 3072 })
    );
    expect(screen.getByTestId("scan-progress")).toHaveTextContent(
      "Analyzing 2 / 4 · Microsoft Edge cache"
    );
    expect(screen.getByTestId("scan-progress-bar")).toHaveStyle({ width: "50%" });
    expect(screen.getByTestId("scan-progress-bytes")).toHaveTextContent("3 KB");

    act(() =>
      emitProgress({ done: 4, total: 4, rule_id: "winapp2.7-zip", label: "7-Zip", total_bytes: 4096 })
    );
    expect(screen.getByTestId("scan-progress-bar")).toHaveStyle({ width: "100%" });

    // Once the scan returns, the normal post-scan hero takes the slot back.
    release([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 4096, paths: [], skipped: 0 },
    ]);
    await waitFor(() => expect(screen.queryByTestId("scan-progress")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("total-bytes")).toHaveTextContent("4 KB"));
  });

  /// The counter used to name the rule that had just *finished*: with a full
  /// Recycle Bin measured last, the hero read "84 / 85 · AMD" for four minutes
  /// while the bin was the one everything was waiting on.
  it("names the rules still being measured, not the one that just finished", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, RECYCLE_BIN]);
    let release: (results: unknown[]) => void = () => {};
    api.scan.mockImplementation(
      () => new Promise((resolve) => { release = resolve as typeof release; })
    );
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() => expect(api.onScanProgress).toHaveBeenCalled());

    act(() =>
      emitProgress({
        done: 2,
        total: 3,
        rule_id: "edge.cache",
        label: "Microsoft Edge cache",
        total_bytes: 1024,
        running: [{ rule_id: "windows.recycle-bin", label: "Recycle Bin" }],
      })
    );
    expect(screen.getByTestId("scan-progress")).toHaveTextContent(
      "Analyzing 2 / 3 · still measuring: Recycle Bin"
    );

    // The last event has nothing left in flight: the counter goes back to
    // naming what it just closed.
    act(() =>
      emitProgress({
        done: 3,
        total: 3,
        rule_id: "windows.recycle-bin",
        label: "Recycle Bin",
        total_bytes: 2048,
        running: [],
      })
    );
    expect(screen.getByTestId("scan-progress")).toHaveTextContent(
      "Analyzing 3 / 3 · Recycle Bin"
    );
    release([]);
  });

  /// A live region fed by every event would read the same sentence hundreds of
  /// times over a thirty-second walk. `done % 10` used to gate this, but never
  /// fires at all below ten rules; time is what actually bounds the silence.
  it("announces the scan at most once every five seconds, and on completion", async () => {
    const user = userEvent.setup();
    let release: (results: unknown[]) => void = () => {};
    api.scan.mockImplementation(
      () => new Promise((resolve) => { release = resolve as typeof release; })
    );
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() => expect(api.onScanProgress).toHaveBeenCalled());

    const live = screen.getByTestId("scan-announcement");
    expect(live).toHaveAttribute("aria-live", "polite");

    // Fake timers only from here: rendering and `userEvent` above need real
    // ones to resolve their own internal waits.
    vi.useFakeTimers();
    try {

      // Three events inside one second: only the first is announced.
      act(() =>
        emitProgress({ done: 1, total: 25, rule_id: "a", label: "A", total_bytes: 1024 })
      );
      expect(live).toHaveTextContent("Analyzing: 1 of 25 rules, 1 KB so far");
      act(() => {
        vi.advanceTimersByTime(400);
        emitProgress({ done: 2, total: 25, rule_id: "b", label: "B", total_bytes: 2048 });
      });
      expect(live).toHaveTextContent("Analyzing: 1 of 25 rules, 1 KB so far");
      act(() => {
        vi.advanceTimersByTime(400);
        emitProgress({ done: 3, total: 25, rule_id: "c", label: "C", total_bytes: 3072 });
      });
      expect(live).toHaveTextContent("Analyzing: 1 of 25 rules, 1 KB so far");

      // Five seconds after the last announcement, the next event is spoken.
      act(() => {
        vi.advanceTimersByTime(4200);
        emitProgress({ done: 4, total: 25, rule_id: "d", label: "D", total_bytes: 4096 });
      });
      expect(live).toHaveTextContent("Analyzing: 4 of 25 rules, 4 KB so far");

      // The final event is always announced, throttle or not.
      act(() =>
        emitProgress({ done: 25, total: 25, rule_id: "z", label: "Z", total_bytes: 5120 })
      );
      expect(live).toHaveTextContent("Analyzing: 25 of 25 rules, 5 KB so far");
    } finally {
      vi.useRealTimers();
    }

    release([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 4096, paths: [], skipped: 0 },
    ]);
    await waitFor(() =>
      expect(live).toHaveTextContent("Analysis complete: 4 KB reclaimable in 1 selected rule")
    );
  });

  it("announces the cleanup report and the rule loading error", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    api.clean.mockResolvedValue({ freed_bytes: 2048, deleted: 2, skipped: [] });
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await clickConfirm(user);

    const report = await screen.findByTestId("clean-report");
    expect(report).toHaveAttribute("role", "status");
    expect(report).toHaveAccessibleName("Last cleanup");
  });

  /// Analyzes, then starts a clean that never resolves: the hero is left on
  /// the state the `clean-progress` events paint.
  async function startPendingClean() {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
    ]);
    api.clean.mockImplementation(() => new Promise(() => {}));
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await clickConfirm(user);
    await waitFor(() => expect(api.onCleanProgress).toHaveBeenCalled());
  }

  /// A disabled "Cleaning…" button said nothing about thirteen minutes of
  /// work. The bar and the running total come from the events.
  it("draws the progress of the clean rule by rule", async () => {
    await startPendingClean();

    expect(screen.getByTestId("hero-status")).toHaveTextContent("Cleaning 1 rule");

    act(() =>
      emitClean({
        done_rules: 1,
        total_rules: 4,
        rule_id: "windows.recycle-bin",
        label: "Recycle Bin",
        files_deleted: 500,
        bytes_freed: 1024,
      })
    );
    expect(screen.getByTestId("clean-progress")).toHaveTextContent(
      "Cleaning 1 / 4 · Recycle Bin"
    );
    expect(screen.getByTestId("clean-progress-bar")).toHaveStyle({ width: "25%" });
    expect(screen.getByRole("progressbar", { name: "Cleaning…" })).toHaveAttribute("aria-valuenow", "25");
    expect(screen.getByTestId("clean-progress-bytes")).toHaveTextContent("1 KB");
    expect(screen.getByTestId("clean-progress-files")).toHaveTextContent("500 files processed");

    act(() =>
      emitClean({
        done_rules: 3,
        total_rules: 4,
        rule_id: "windows.temp",
        label: "Temporary files",
        files_deleted: 1200,
        bytes_freed: 3072,
      })
    );
    expect(screen.getByTestId("clean-progress")).toHaveTextContent(
      "Cleaning 3 / 4 · Temporary files"
    );
    expect(screen.getByTestId("clean-progress-bar")).toHaveStyle({ width: "75%" });
    expect(screen.getByTestId("clean-progress-bytes")).toHaveTextContent("3 KB");
    expect(screen.getByTestId("clean-progress-files")).toHaveTextContent("1,200 files processed");

    // The action bar keeps its disabled button while all this happens.
    expect(screen.getByRole("button", { name: /Cleaning/ })).toBeDisabled();
  });

  it("keeps progress below completion while the only rule is recycling files", async () => {
    await startPendingClean();
    act(() => emitClean({ done_rules: 0, total_rules: 1, rule_id: "windows.temp", label: "Temporary files",
      files_deleted: 500, bytes_freed: 0, bytes_recycled: 1024 }));
    expect(screen.getByTestId("clean-progress-bar")).toHaveStyle({ width: "0%" });
    expect(screen.getByTestId("clean-progress-bytes")).toHaveTextContent("1 KB");
    expect(screen.getByTestId("clean-progress-files")).toHaveTextContent("500 files processed");
    expect(screen.getByRole("button", { name: /Cleaning/ })).toBeDisabled();
    expect(screen.queryByTestId("clean-report")).toBeNull();
  });

  /// A progress event repaints the panel several times a second; the rule
  /// rows, and the up to 100 paths of an open list, have nothing new to show.
  it("does not repaint an open path list on every progress event", async () => {
    const user = userEvent.setup();
    api.scan.mockResolvedValue([{ rule_id: "windows.temp", file_count: 1, total_bytes: 1024,
      paths: ["C:\\sandbox\\one.tmp"], skipped: 0 }]);
    api.clean.mockImplementation(() => new Promise(() => {}));
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await user.click(await screen.findByTestId("toggle-paths-windows.temp"));
    await screen.findByTestId("exclude-file-windows.temp-0");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await clickConfirm(user);
    await waitFor(() => expect(api.onCleanProgress).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("exclude-file-windows.temp-0")).toBeDisabled());

    pathListRenders.mockClear();
    for (const done of [1, 2, 3]) {
      act(() =>
        emitClean({ done_rules: done, total_rules: 4, rule_id: "edge.cache", label: "Microsoft Edge cache",
          files_deleted: done * 100, bytes_freed: done * 1024 })
      );
    }

    expect(screen.getByTestId("clean-progress")).toHaveTextContent("Cleaning 3 / 4");
    expect(screen.getByTestId("exclude-file-windows.temp-0")).toBeInTheDocument();
    expect(pathListRenders).not.toHaveBeenCalled();
  });

  /// `done_rules % 10` never fires below ten rules, and a rule reporting every
  /// 500 files never moves `done_rules` at all in between: time is what
  /// actually bounds how long the live region stays silent.
  it("announces the clean at most once every five seconds, and on completion", async () => {
    await startPendingClean();
    // Fake timers only from here: `startPendingClean` drives `userEvent`,
    // which needs real ones to resolve its own internal delays.
    vi.useFakeTimers();
    try {
      const live = screen.getByTestId("scan-announcement");

      // Three events inside one second, same rule still running: only the
      // first is announced.
      act(() =>
        emitClean({ done_rules: 1, total_rules: 25, rule_id: "a", label: "A", files_deleted: 500, bytes_freed: 1024 })
      );
      expect(live).toHaveTextContent("Cleaning: 1 of 25 rules, 1 KB processed so far");
      act(() => {
        vi.advanceTimersByTime(400);
        emitClean({ done_rules: 1, total_rules: 25, rule_id: "a", label: "A", files_deleted: 1000, bytes_freed: 2048 });
      });
      expect(live).toHaveTextContent("Cleaning: 1 of 25 rules, 1 KB processed so far");
      act(() => {
        vi.advanceTimersByTime(400);
        emitClean({ done_rules: 1, total_rules: 25, rule_id: "a", label: "A", files_deleted: 1500, bytes_freed: 3072 });
      });
      expect(live).toHaveTextContent("Cleaning: 1 of 25 rules, 1 KB processed so far");

      // Five seconds after the last announcement, the next event is spoken —
      // even though it is still the very same rule.
      act(() => {
        vi.advanceTimersByTime(4200);
        emitClean({ done_rules: 1, total_rules: 25, rule_id: "a", label: "A", files_deleted: 2000, bytes_freed: 4096 });
      });
      expect(live).toHaveTextContent("Cleaning: 1 of 25 rules, 4 KB processed so far");

      // The final event is always announced, throttle or not.
      act(() =>
        emitClean({ done_rules: 25, total_rules: 25, rule_id: "z", label: "Z", files_deleted: 3000, bytes_freed: 5120 })
      );
      expect(live).toHaveTextContent("Cleaning: 25 of 25 rules, 5 KB processed so far");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the active scan by its operation id and requires a fresh analysis", async () => {
    const user = userEvent.setup();
    let rejectScan!: (reason: string) => void;
    api.scan.mockResolvedValueOnce([{ rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 }])
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectScan = reject; }))
      .mockResolvedValueOnce([]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() => expect(screen.getByTestId("total-bytes")).toHaveTextContent("1 KB"));
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await user.click(await screen.findByRole("button", { name: "Cancel operation" }));
    const operationId = api.scan.mock.calls[1][1];
    expect(operationId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(api.cancelOperation).toHaveBeenCalledExactlyOnceWith(operationId);
    expect(screen.getByRole("button", { name: "Stopping after the current operation…" })).toBeDisabled();
    await act(async () => rejectScan("operation-cancelled"));
    expect(screen.getByTestId("scan-announcement")).toHaveTextContent("Analysis cancelled. Analyze again before cleaning.");
    // Visible too, not only to a screen reader: the hero alone shows "—".
    expect(toast.info).toHaveBeenCalledExactlyOnceWith("Analysis cancelled. Analyze again before cleaning.");
    expect(screen.queryByTestId("total-bytes")).toBeNull();
    expect(screen.getByRole("button", { name: /^Clean/ })).toBeDisabled();
    expect(api.clean).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    expect(api.scan.mock.calls[2][1]).not.toBe(operationId);
    expect(api.cancelOperation).toHaveBeenCalledTimes(1);
  });

  it("preserves the partial report after cancelling cleanup without announcing success", async () => {
    const user = userEvent.setup();
    let finishClean!: (report: { freed_bytes: number; recycled_bytes: number; deleted: number; skipped: []; cancelled: boolean }) => void;
    api.scan.mockResolvedValue([{ rule_id: "windows.temp", file_count: 1000, total_bytes: 8192, paths: [], skipped: 0 }]);
    api.clean.mockImplementation(() => new Promise((resolve) => { finishClean = resolve; }));
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");
    await user.click(screen.getByRole("button", { name: /^Clean/ }));
    await clickConfirm(user);
    await user.click(await screen.findByRole("button", { name: "Cancel operation" }));
    const operationId = api.clean.mock.calls[0][3];
    expect(operationId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(operationId).not.toBe(api.scan.mock.calls[0][1]);
    expect(api.cancelOperation).toHaveBeenCalledExactlyOnceWith(operationId);
    expect(screen.getByRole("button", { name: /Cleaning/ })).toBeDisabled();
    await act(async () => finishClean({ freed_bytes: 1024, recycled_bytes: 4096, deleted: 500, skipped: [], cancelled: true }));
    const report = await screen.findByTestId("clean-report");
    expect(report).toHaveTextContent("Cleanup cancelled. The report shows the files already processed.");
    expect(report).toHaveTextContent("1 KB permanently removed");
    expect(report).toHaveTextContent("4 KB sent to the Recycle Bin");
    expect(report).toHaveTextContent("500 files processed");
    expect(toast.success).not.toHaveBeenCalled();
    // The report sits below the rule list: the toast is what says it stopped.
    expect(toast.info).toHaveBeenCalledExactlyOnceWith("Cleanup cancelled. The report shows the files already processed.");
    expect(screen.queryByTestId("total-bytes")).toBeNull();
    expect(screen.getByRole("button", { name: /^Clean/ })).toBeDisabled();
  });

  /// An event arriving outside a clean (a previous run finishing late) must not
  /// repaint a hero that is showing results.
  it("ignores clean progress events when no clean is pending", async () => {
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await waitFor(() => expect(api.onCleanProgress).toHaveBeenCalled());

    act(() =>
      emitClean({
        done_rules: 1,
        total_rules: 4,
        rule_id: "windows.temp",
        label: "Temporary files",
        files_deleted: 10,
        bytes_freed: 1024,
      })
    );
    expect(screen.queryByTestId("clean-progress")).toBeNull();
    expect(screen.queryByTestId("clean-progress-bytes")).toBeNull();
    // The nodes above only render while a clean runs: the live region is what
    // the guard actually keeps quiet.
    expect(screen.getByTestId("scan-announcement")).toBeEmptyDOMElement();
  });

  it("raises the rule loading error as an alert", async () => {
    api.listRules.mockRejectedValue("rules.toml is invalid: bad risk");
    render(<CleanPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent("rules.toml is invalid");
  });

  /// An event arriving outside a scan (a previous run finishing late) must not
  /// repaint a hero that is showing results.
  it("ignores progress events when no scan is pending", async () => {
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await waitFor(() => expect(api.onScanProgress).toHaveBeenCalled());

    act(() =>
      emitProgress({ done: 1, total: 4, rule_id: "windows.temp", label: "Temporary files", total_bytes: 1024 })
    );
    expect(screen.queryByTestId("scan-progress")).toBeNull();
    // `scan-progress` only renders while a scan runs: the live region is what
    // the guard actually keeps quiet.
    expect(screen.getByTestId("scan-announcement")).toBeEmptyDOMElement();
  });

  /// The listeners are subscribed once; a language picked during a long walk
  /// must reach what they announce.
  it("announces progress in the language picked while the walk runs", async () => {
    const user = userEvent.setup();
    api.scan.mockImplementation(() => new Promise(() => {}));
    api.clean.mockImplementation(() => new Promise(() => {}));
    function SwitchToFrench() {
      const { setPreference } = useI18n();
      return <button onClick={() => setPreference("fr")}>fr</button>;
    }
    render(
      <I18nProvider>
        <SwitchToFrench />
        <CleanPanel />
      </I18nProvider>,
    );
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await waitFor(() => expect(api.onScanProgress).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "fr" }));

    act(() =>
      emitProgress({ done: 1, total: 4, rule_id: "windows.temp", label: "Temporary files", total_bytes: 1536 })
    );
    expect(screen.getByTestId("scan-announcement")).toHaveTextContent("Analyse : 1 sur 4 règles, 1,5 Ko jusqu’ici");
  });

  it("stops listening for progress when it unmounts", async () => {
    const { unmount } = render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await waitFor(() => expect(api.onScanProgress).toHaveBeenCalled());

    unmount();
    await waitFor(() => expect(unlisten).toHaveBeenCalled());
    await waitFor(() => expect(cleanUnlisten).toHaveBeenCalled());
  });

  /// Biggest wins first: the scan decides what is worth looking at.
  it("unfolds the categories holding bytes and folds the empty ones after a scan", async () => {
    const user = userEvent.setup();
    api.listRules.mockResolvedValue([...RULES, APP_RULE]);
    api.scan.mockResolvedValue([
      { rule_id: "windows.temp", file_count: 1, total_bytes: 1024, paths: [], skipped: 0 },
      { rule_id: "edge.cache", file_count: 0, total_bytes: 0, paths: [], skipped: 0 },
      { rule_id: "winapp2.7-zip", file_count: 1, total_bytes: 4096, paths: [], skipped: 0 },
    ]);
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    await user.click(screen.getByTestId("toggle-category-Applications"));
    await user.click(await screen.findByLabelText("7-Zip"));
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    await screen.findByTestId("total-bytes");

    expect(screen.getByTestId("toggle-category-Applications")).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    expect(screen.getByLabelText("7-Zip")).toBeInTheDocument();
    expect(screen.getByLabelText("Temporary files")).toBeInTheDocument();
    expect(screen.getByTestId("toggle-category-Browsers")).toHaveAttribute(
      "aria-expanded",
      "false"
    );
    expect(screen.queryByLabelText("Microsoft Edge cache")).toBeNull();

    // A fold the user asks for after the scan is respected.
    await user.click(screen.getByTestId("toggle-category-System"));
    expect(screen.queryByLabelText("Temporary files")).toBeNull();
  });

  it("shows the first-launch hint until it is dismissed, and remembers it", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    const { unmount } = render(<CleanPanel />);

    const hint = await screen.findByTestId("first-launch-hint");
    expect(hint).toHaveTextContent(/Recycle Bin/);
    await user.click(screen.getByRole("button", { name: /Got it/ }));
    expect(screen.queryByTestId("first-launch-hint")).toBeNull();
    expect(window.localStorage.getItem("wincleaner.hintDismissed")).toBe("1");

    unmount();
    render(<CleanPanel />);
    await screen.findByLabelText("Temporary files");
    expect(screen.queryByTestId("first-launch-hint")).toBeNull();
  });

  describe("sandbox verdict", () => {
    const SANDBOX = {
      root: String.raw`C:\Users\T\AppData\Local\Temp\wincleaner-sandbox-1a2b`,
      sentinels: 52,
      junk: 119,
      winapp2_rules: 14,
    };

    const PASS = {
      sentinels_total: 52,
      sentinels_intact: 52,
      sentinels_damaged: [],
      junk_total: 119,
      junk_removed: 119,
      junk_remaining: [],
      rules_cleaned: 9,
      outside_total: 2,
      outside_intact: 2,
      junctions_refused: true,
    };

    beforeEach(() => {
      api.scan.mockResolvedValue([
        { rule_id: "windows.temp", file_count: 2, total_bytes: 2048, paths: [], skipped: 0 },
      ]);
    });

    async function cleanOnce() {
      const user = userEvent.setup();
      render(<CleanPanel sandbox={SANDBOX} />);
      await screen.findByLabelText("Temporary files");
      await user.click(screen.getByRole("button", { name: /Analyze/ }));
      await screen.findByTestId("total-bytes");
      await user.click(screen.getByRole("button", { name: /^Clean/ }));
      await clickConfirm(user);
    }

    it("is not asked for outside the sandbox", async () => {
      const user = userEvent.setup();
      render(<CleanPanel />);
      await screen.findByLabelText("Temporary files");
      await user.click(screen.getByRole("button", { name: /Analyze/ }));
      await screen.findByTestId("total-bytes");
      await user.click(screen.getByRole("button", { name: /^Clean/ }));
      await clickConfirm(user);
      await screen.findByTestId("clean-report");
      expect(api.sandboxVerify).not.toHaveBeenCalled();
      expect(screen.queryByTestId("sandbox-verdict")).toBeNull();
    });

    it("reads the disk back after a sandbox clean and passes", async () => {
      api.sandboxVerify.mockResolvedValue(PASS);
      await cleanOnce();

      const verdict = await screen.findByTestId("sandbox-verdict");
      expect(verdict).toHaveAttribute("data-verdict", "pass");
      expect(verdict).toHaveTextContent("Sentinels intact 52 / 52");
      expect(verdict).toHaveTextContent("Junk removed 119 / 119 for the 9 rules cleaned");
      expect(verdict).toHaveTextContent("Junction baits untouched 2 / 2");
      expect(api.sandboxVerify).toHaveBeenCalledWith(["windows.temp"]);
    });

    it("names what was damaged or survived when it fails", async () => {
      api.sandboxVerify.mockResolvedValue({
        ...PASS,
        sentinels_intact: 51,
        sentinels_damaged: [String.raw`C:\sandbox\profile\Documents\thesis.docx`],
        junk_removed: 118,
        junk_remaining: [String.raw`C:\sandbox\profile\AppData\Local\Temp\stray.tmp`],
        outside_intact: 1,
        junctions_refused: false,
      });
      await cleanOnce();

      const verdict = await screen.findByTestId("sandbox-verdict");
      expect(verdict).toHaveAttribute("data-verdict", "fail");
      expect(verdict).toHaveTextContent("Sentinels intact 51 / 52");
      expect(verdict).toHaveTextContent("thesis.docx");
      expect(verdict).toHaveTextContent("stray.tmp");
      expect(verdict).toHaveTextContent("Junction baits untouched 1 / 2");
      expect(verdict).toHaveTextContent("A junction the sandbox planted no longer stands.");
    });

    /// A verify that fails says nothing about the clean that succeeded: the
    /// report used to be thrown away and replaced by the rules-error screen.
    it("keeps the cleanup report when reading the sandbox back fails", async () => {
      api.sandboxVerify.mockRejectedValue("No sandbox is active.");
      await cleanOnce();

      expect(await screen.findByTestId("clean-report")).toBeInTheDocument();
      expect(screen.queryByTestId("rules-error")).toBeNull();
      expect(screen.queryByTestId("sandbox-verdict")).toBeNull();
      expect(await screen.findByTestId("sandbox-verdict-error")).toHaveTextContent(
        "No sandbox is active.",
      );
    });

    /// The sandbox exists to exercise everything: holding back the rules a
    /// real profile would leave unchecked is the whole point of not being a
    /// real profile.
    it("starts with every available rule checked", async () => {
      api.listRules.mockResolvedValue([...RULES, { ...RECYCLE_BIN, default_checked: false }]);
      render(<CleanPanel sandbox={SANDBOX} />);
      await screen.findByLabelText("Temporary files");
      expect(screen.getByLabelText("Recycle Bin")).toBeChecked();
    });

    it("leaves the default selection alone outside the sandbox", async () => {
      api.listRules.mockResolvedValue([...RULES, { ...RECYCLE_BIN, default_checked: false }]);
      render(<CleanPanel />);
      await screen.findByLabelText("Temporary files");
      expect(screen.getByLabelText("Recycle Bin")).not.toBeChecked();
    });
  });

  /// The native rules' French label (`label_fr` in rules.toml) shows up only
  /// when the interface is French; Winapp2 rules have none and always fall
  /// back to English. `CleanPanel` has no provider of its own in the tests
  /// above (default context: English), so these wrap it in `I18nProvider`.
  describe("native rule labels in French", () => {
    afterEach(() => {
      window.localStorage.removeItem(LANGUAGE_KEY);
    });

    it("shows the French label when the interface is French", async () => {
      window.localStorage.setItem(LANGUAGE_KEY, "fr");
      render(
        <I18nProvider>
          <CleanPanel />
        </I18nProvider>,
      );
      expect(await screen.findByText("Fichiers temporaires")).toBeInTheDocument();
      // A Winapp2-style rule with no label_fr still reads in English.
      expect(screen.getByText("Microsoft Edge cache")).toBeInTheDocument();
    });

    /// Why a rule is greyed out is the back end explaining the machine, not
    /// rule data: it turns with the interface, and the English the back end
    /// wrote is never the sentence on screen.
    it("says why a rule is unavailable in French, keeping the English as the tooltip", async () => {
      const raw = "environment variable %TEMP% resolves to the user profile itself";
      api.listRules.mockResolvedValue([
        {
          ...RULES[0],
          default_checked: false,
          unavailable_reason: raw,
          unavailable_code: "unsafe-variable",
          unavailable_var: "TEMP",
        },
        RULES[1],
      ]);
      window.localStorage.setItem(LANGUAGE_KEY, "fr");
      render(
        <I18nProvider>
          <CleanPanel />
        </I18nProvider>,
      );
      const reason = await screen.findByTestId("unavailable-windows.temp");
      expect(reason).toHaveTextContent(
        /^Indisponible sur cette machine : %TEMP% désigne un dossier à partir duquel il n’est pas sûr de nettoyer/,
      );
      expect(reason).not.toHaveTextContent(/resolves to/);
      expect(reason).toHaveAttribute("title", raw);
    });

    it("shows the English label when the interface is English", async () => {
      render(<CleanPanel />);
      expect(await screen.findByText("Temporary files")).toBeInTheDocument();
    });

    it("uses the French label in the Analyze progress line", async () => {
      const user = userEvent.setup();
      let release: (results: unknown[]) => void = () => {};
      api.scan.mockImplementation(
        () => new Promise((resolve) => { release = resolve as typeof release; })
      );
      window.localStorage.setItem(LANGUAGE_KEY, "fr");
      render(
        <I18nProvider>
          <CleanPanel />
        </I18nProvider>,
      );
      await screen.findByText("Fichiers temporaires");
      await user.click(screen.getByRole("button", { name: /Analyser/ }));
      await waitFor(() => expect(api.onScanProgress).toHaveBeenCalled());

      // Rust never localises the event's own `label` (see CLAUDE.md): the
      // front end looks the French label up by `rule_id` from the loaded
      // rule summaries instead of trusting the event's English text.
      act(() =>
        emitProgress({
          done: 1,
          total: 1,
          rule_id: "windows.temp",
          label: "Temporary files",
          total_bytes: 1024,
        })
      );
      expect(screen.getByTestId("scan-progress")).toHaveTextContent("Fichiers temporaires");

      release([]);
    });

    /// French keeps the singular for 0 and 1: "1 ignorés" and "1 fichiers"
    /// were what the plain strings printed.
    it("agrees the skipped and processed counts with their nouns", async () => {
      const user = userEvent.setup();
      api.scan.mockResolvedValue([
        { rule_id: "windows.temp", file_count: 3, total_bytes: 3072, paths: [], skipped: 1 },
      ]);
      api.clean.mockImplementation(() => new Promise(() => {}));
      window.localStorage.setItem(LANGUAGE_KEY, "fr");
      render(
        <I18nProvider>
          <CleanPanel />
        </I18nProvider>,
      );
      await screen.findByText("Fichiers temporaires");
      await user.click(screen.getByRole("button", { name: /Analyser/ }));
      expect(await screen.findByTestId("result-windows.temp")).toHaveTextContent("1 ignoré");
      expect(screen.getByTestId("result-windows.temp")).not.toHaveTextContent("1 ignorés");

      await user.click(screen.getByRole("button", { name: /^Nettoyer/ }));
      const confirm = await screen.findByRole("button", { name: /Confirmer/ });
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + CONFIRM_ARM_MS);
      try {
        await user.click(confirm);
      } finally {
        now.mockRestore();
      }
      await waitFor(() => expect(api.onCleanProgress).toHaveBeenCalled());
      act(() =>
        emitClean({ done_rules: 0, total_rules: 1, rule_id: "windows.temp", label: "Temporary files",
          files_deleted: 1, bytes_freed: 1024 })
      );
      expect(screen.getByTestId("clean-progress-files")).toHaveTextContent("1 fichier traité");
    });
  });
});
