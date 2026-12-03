import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const api = {
  listStartup: vi.fn(),
  setStartupEnabled: vi.fn(),
};

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    listStartup: () => api.listStartup(),
    setStartupEnabled: (id: string, enabled: boolean) => api.setStartupEnabled(id, enabled),
  };
});

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { StartupPanel } from "./StartupPanel";
import { I18nProvider, LANGUAGE_KEY } from "@/i18n";
import { toast } from "sonner";

const ENTRIES = [
  {
    id: "run:OneDrive",
    name: "OneDrive",
    command: String.raw`C:\Program Files\OneDrive\OneDrive.exe /background`,
    source: "run",
    enabled: true,
  },
  {
    id: "folder:Notes.lnk",
    name: "Notes.lnk",
    command: String.raw`C:\Users\T\AppData\Roaming\...\Startup\Notes.lnk`,
    source: "folder",
    enabled: false,
  },
  {
    id: "run-once:Patch",
    name: "Patch",
    command: String.raw`C:\Temp\patch.exe`,
    source: "run-once",
    enabled: true,
  },
];

describe("StartupPanel", () => {
  beforeEach(() => {
    localStorage.clear();
    api.listStartup.mockReset().mockResolvedValue(ENTRIES);
    api.setStartupEnabled.mockReset().mockResolvedValue(undefined);
  });

  it("shows one row per entry with name, command and source", async () => {
    render(<StartupPanel />);
    expect(await screen.findByText("OneDrive")).toBeInTheDocument();
    const row = screen.getByTestId("startup-row-run:OneDrive");
    expect(row).toHaveTextContent("OneDrive.exe /background");
    expect(row).toHaveTextContent("Registry (Run)");
    expect(screen.getByTestId("startup-row-folder:Notes.lnk")).toHaveTextContent(
      "Startup folder"
    );
    expect(screen.getByTestId("startup-row-run-once:Patch")).toHaveTextContent(
      "Registry (RunOnce)"
    );
  });

  /// A screen reader names a table before reading a cell of it; without a
  /// caption there was nothing to name.
  it("agrees the enabled count with its own number", async () => {
    localStorage.setItem(LANGUAGE_KEY, "fr");
    api.listStartup.mockResolvedValue(ENTRIES.slice(0, 2));
    render(<I18nProvider><StartupPanel /></I18nProvider>);
    expect(await screen.findByText("2 programmes, 1 activé")).toBeInTheDocument();
  });

  it("names the table", async () => {
    render(<StartupPanel />);
    expect(await screen.findByRole("table", { name: "Programs that start with your session" }))
      .toBeInTheDocument();
  });

  /// The switch sliding is the whole feedback a sighted user gets, and the
  /// toast lives in the shell: the row reports its own outcome.
  it("announces the new state of a row it toggled", async () => {
    const user = userEvent.setup();
    render(<StartupPanel />);
    await user.click(await screen.findByLabelText("Enable OneDrive"));
    const live = screen.getByTestId("startup-announcement");
    expect(live).toHaveAttribute("aria-live", "polite");
    await waitFor(() => expect(live).toHaveTextContent("OneDrive disabled at startup"));
  });

  it("announces a toggle that failed", async () => {
    const user = userEvent.setup();
    api.setStartupEnabled.mockRejectedValue("access denied");
    render(<StartupPanel />);
    await user.click(await screen.findByLabelText("Enable OneDrive"));
    await waitFor(() =>
      expect(screen.getByTestId("startup-announcement")).toHaveTextContent(
        "OneDrive could not be changed"
      )
    );
    // The back end's own words are the detail, not the message.
    expect(toast.error).toHaveBeenLastCalledWith("OneDrive could not be changed", {
      description: "access denied",
    });
  });

  it("reflects the enabled state of each entry", async () => {
    render(<StartupPanel />);
    expect(await screen.findByLabelText("Enable OneDrive")).toBeChecked();
    expect(screen.getByLabelText("Enable Notes.lnk")).not.toBeChecked();
  });

  it("disables an entry and refreshes the list", async () => {
    const user = userEvent.setup();
    render(<StartupPanel />);
    const toggle = await screen.findByLabelText("Enable OneDrive");
    api.listStartup.mockResolvedValue([
      { ...ENTRIES[0], enabled: false },
      ENTRIES[1],
      ENTRIES[2],
    ]);
    await user.click(toggle);
    await waitFor(() =>
      expect(api.setStartupEnabled).toHaveBeenCalledWith("run:OneDrive", false)
    );
    await waitFor(() => expect(screen.getByLabelText("Enable OneDrive")).not.toBeChecked());
  });

  it("the switch of a RunOnce entry is disabled", async () => {
    render(<StartupPanel />);
    expect(await screen.findByLabelText("Enable Patch")).toHaveAttribute(
      "aria-disabled",
      "true"
    );
  });

  it("says it is reading, not that the list is empty, until the first read returns", () => {
    api.listStartup.mockReturnValue(new Promise(() => {}));
    render(<StartupPanel />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading startup programs…");
    expect(screen.queryByTestId("startup-empty")).toBeNull();
  });

  it("shows a message when the list is empty", async () => {
    api.listStartup.mockResolvedValue([]);
    render(<StartupPanel />);
    expect(await screen.findByTestId("startup-empty")).toBeInTheDocument();
  });

  it("shows the error when reading fails", async () => {
    api.listStartup.mockRejectedValue("cannot access startup entries: denied");
    render(<StartupPanel />);
    expect(await screen.findByTestId("startup-error")).toHaveTextContent("denied");
  });

  it("searches commands and filters enabled, disabled and read-only entries", async () => {
    const user = userEvent.setup();
    render(<StartupPanel />);
    await screen.findByText("OneDrive");
    await user.type(screen.getByRole("searchbox"), "background");
    expect(screen.getByTestId("startup-row-run:OneDrive")).toBeInTheDocument();
    expect(screen.queryByTestId("startup-row-folder:Notes.lnk")).toBeNull();
    await user.clear(screen.getByRole("searchbox"));
    await user.selectOptions(screen.getByLabelText("Program status"), "disabled");
    expect(screen.getByTestId("startup-row-folder:Notes.lnk")).toBeInTheDocument();
    expect(screen.queryByTestId("startup-row-run:OneDrive")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Program status"), "readOnly");
    expect(screen.getByTestId("startup-row-run-once:Patch")).toBeInTheDocument();
    expect(screen.queryByTestId("startup-row-folder:Notes.lnk")).toBeNull();
    await user.type(screen.getByRole("searchbox"), "missing");
    expect(screen.getByText("No programs match these filters.")).toBeInTheDocument();
  });

  it("refreshes from Windows without clearing the active search", async () => {
    const user = userEvent.setup();
    render(<StartupPanel />);
    await screen.findByText("OneDrive");
    await user.type(screen.getByRole("searchbox"), "OneDrive");
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.listStartup).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("searchbox")).toHaveValue("OneDrive");
  });

  it("offers a retry after the initial read failed", async () => {
    const user = userEvent.setup();
    api.listStartup.mockRejectedValueOnce("denied").mockResolvedValue(ENTRIES);
    render(<StartupPanel />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText("OneDrive")).toBeInTheDocument();
  });

  it("locks every switch until a pending change has finished", async () => {
    const user = userEvent.setup();
    const onBusyChange = vi.fn();
    let finish!: () => void;
    api.setStartupEnabled.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    render(<StartupPanel onBusyChange={onBusyChange} />);
    await user.click(await screen.findByLabelText("Enable OneDrive"));
    expect(screen.getByLabelText("Enable Notes.lnk")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    await act(async () => { finish(); });
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(api.setStartupEnabled).toHaveBeenCalledTimes(1);
  });

  it("reports a successful write separately from a failed follow-up read", async () => {
    const user = userEvent.setup();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    render(<StartupPanel />);
    const toggle = await screen.findByLabelText("Enable OneDrive");
    api.listStartup.mockRejectedValue("read failed");
    await user.click(toggle);
    await screen.findByTestId("startup-error");
    expect(toast.success).toHaveBeenCalledWith("OneDrive disabled at startup");
    expect(toast.error).not.toHaveBeenCalled();
    expect(api.setStartupEnabled).toHaveBeenCalledWith("run:OneDrive", false);
  });

  it("puts the switch back when the write fails", async () => {
    const user = userEvent.setup();
    api.setStartupEnabled.mockRejectedValue("access denied");
    render(<StartupPanel />);
    const toggle = await screen.findByLabelText("Enable OneDrive");
    await user.click(toggle);
    await waitFor(() => expect(screen.getByLabelText("Enable OneDrive")).toBeChecked());
  });

  it("announces that only the current session is listed", async () => {
    render(<StartupPanel />);
    expect(await screen.findByTestId("startup-scope")).toHaveTextContent(
      /HKCU.*Startup folder.*elevation/s
    );
  });

  /// The startup keys are the real registry, which no sandbox can stand in
  /// for: the backend refuses both commands while one is active, so the screen
  /// must not even ask.
  it("shows a notice instead of the table while a sandbox is active", async () => {
    render(
      <StartupPanel
        sandbox={{
          root: String.raw`C:\Users\T\AppData\Local\Temp\wincleaner-sandbox-1a2b`,
          sentinels: 52,
          junk: 119,
          winapp2_rules: 14,
        }}
      />
    );
    const notice = await screen.findByTestId("startup-sandbox-notice");
    expect(notice).toHaveTextContent(/registry/i);
    expect(screen.queryByText("OneDrive")).not.toBeInTheDocument();
    expect(api.listStartup).not.toHaveBeenCalled();
  });
});
