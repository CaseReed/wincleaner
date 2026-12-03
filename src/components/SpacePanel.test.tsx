import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const api = {
  spaceScan: vi.fn(),
  spaceReveal: vi.fn(),
  spaceExplore: vi.fn(),
  cancelOperation: vi.fn(),
};

/// Set by the `onSpaceProgress` mock: plays the events Rust would emit.
let emitSpace: (p: { done: number; total: number; root: string; total_bytes: number }) => void = () => {};

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    spaceScan: (operationId?: string) => api.spaceScan(operationId),
    spaceReveal: (kind: string, index: number, scanId: number) => api.spaceReveal(kind, index, scanId),
    spaceExplore: (scanId: number, kind: string, index: number, operationId?: string) =>
      api.spaceExplore(scanId, kind, index, operationId),
    cancelOperation: (operationId: string) => api.cancelOperation(operationId),
    onSpaceProgress: (cb: typeof emitSpace) => {
      emitSpace = cb;
      return Promise.resolve(() => {});
    },
  };
});

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

import { toast } from "sonner";
const toastError = vi.mocked(toast.error);

import { I18nProvider, LANGUAGE_KEY } from "@/i18n";
import { SpacePanel, baseName } from "./SpacePanel";
import type { SpaceResult } from "@/lib/space-api";

const SANDBOX = {
  root: String.raw`C:\Users\T\AppData\Local\Temp\wincleaner-sandbox-1a2b`,
  sentinels: 52,
  junk: 119,
  winapp2_rules: 14,
};

/// 2023-05-04, as epoch milliseconds: what Rust sends for `modified`.
const MODIFIED = Date.UTC(2023, 4, 4, 12);

const RESULT: SpaceResult = {
  scan_id: 1,
  scope: null,
  roots: [
    { name: "downloads", path: String.raw`C:\Users\T\Downloads`, bytes: 3_000_000, files: 40 },
    { name: "pictures", path: String.raw`C:\Users\T\Pictures`, bytes: 1_000_000, files: 12 },
  ],
  files: [
    {
      index: 0,
      path: String.raw`C:\Users\T\Downloads\installer.iso`,
      bytes: 2_500_000,
      modified: MODIFIED,
    },
    {
      index: 1,
      path: String.raw`C:\Users\T\Pictures\holiday.raw`,
      bytes: 900_000,
      modified: null,
    },
  ],
  folders: [
    { index: 0, path: String.raw`C:\Users\T\Downloads\archive`, bytes: 2_800_000, files: 31 },
  ],
  skipped_files: 0,
  skipped_roots: [] as string[],
};

async function measure() {
  await userEvent.click(screen.getByRole("button", { name: "Measure" }));
  await waitFor(() => expect(screen.getByTestId("space-files")).toBeInTheDocument());
}

describe("SpacePanel", () => {
  beforeEach(() => {
    localStorage.clear();
    toastError.mockReset();
    api.spaceScan.mockReset().mockResolvedValue(RESULT);
    api.spaceReveal.mockReset().mockResolvedValue(undefined);
    api.cancelOperation.mockReset().mockResolvedValue(true);
    api.spaceExplore.mockReset().mockImplementation((_id, kind) => Promise.resolve(kind === "overview"
      ? { ...RESULT, scan_id: 3 }
      : { ...RESULT, scan_id: 2, scope: RESULT.roots[0], files: [RESULT.files[0]] }));
  });

  it("measures nothing until asked", () => {
    render(<SpacePanel />);
    expect(screen.getByText("Measure to see where your space has gone.")).toBeInTheDocument();
    expect(api.spaceScan).not.toHaveBeenCalled();
    // Not "0 B": nothing has been measured, and the Cleanup hero says exactly
    // that with the same em dash.
    expect(screen.getByTestId("space-total")).toHaveTextContent("—");
  });

  it("shows the roots, the largest files and the largest folders", async () => {
    render(<SpacePanel />);
    await measure();

    // Header card: the total across the roots, then one bar per root.
    expect(screen.getByTestId("space-total")).toHaveTextContent("3.8 MB");
    expect(screen.getByTestId("space-root-downloads")).toHaveTextContent("Downloads");
    expect(screen.getByTestId("space-root-pictures")).toHaveTextContent("Pictures");

    const file = screen.getByTestId("space-file-0");
    expect(file).toHaveTextContent("installer.iso");
    expect(file).toHaveTextContent("2.4 MB");
    expect(file).toHaveTextContent("May 4, 2023");
    // No date is an em dash, not "Invalid Date".
    expect(screen.getByTestId("space-file-1")).toHaveTextContent("—");

    const folder = screen.getByTestId("space-folder-0");
    expect(folder).toHaveTextContent("archive");
    expect(folder).toHaveTextContent("31 files");
  });

  /// The row's index is the whole payload: no path ever travels back to Rust.
  it("reveals a row by its index, never by its path", async () => {
    render(<SpacePanel />);
    await measure();

    await userEvent.click(
      screen.getByRole("button", { name: "Reveal holiday.raw in Explorer" }),
    );
    expect(api.spaceReveal).toHaveBeenCalledWith("file", 1, 1);

    await userEvent.click(screen.getByRole("button", { name: "Reveal archive in Explorer" }));
    expect(api.spaceReveal).toHaveBeenCalledWith("folder", 0, 1);
  });

  /// The back end words this refusal itself, in English: the toast says it in
  /// the interface language and keeps those words as its detail.
  it("reports a reveal the back end refused", async () => {
    const refusal = "\"C:\\Users\\T\\Downloads\\installer.iso\" no longer exists";
    api.spaceReveal.mockRejectedValue(refusal);
    render(<SpacePanel />);
    await measure();

    await userEvent.click(
      screen.getByRole("button", { name: "Reveal installer.iso in Explorer" }),
    );
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError).toHaveBeenCalledWith("This item could not be shown in Explorer.", {
      description: refusal,
    });
  });

  it("names the roots it could not measure", async () => {
    api.spaceScan.mockResolvedValue({ ...RESULT, skipped_roots: ["videos"] });
    render(<SpacePanel />);
    await measure();
    expect(screen.getByTestId("space-skipped-roots")).toHaveTextContent("Videos");
  });

  /// `busy` takes a render to disable the button: two clicks landing inside
  /// that gap both started a measurement.
  it("starts one measurement for a double click", () => {
    api.spaceScan.mockImplementation(() => new Promise(() => {}));
    render(<SpacePanel />);
    const button = screen.getByRole("button", { name: "Measure" });

    act(() => {
      button.click();
      button.click();
    });

    expect(api.spaceScan).toHaveBeenCalledTimes(1);
  });

  it("says so when the measurement fails", async () => {
    api.spaceScan.mockRejectedValue("the profile could not be resolved");
    render(<SpacePanel />);
    await userEvent.click(screen.getByRole("button", { name: "Measure" }));
    await waitFor(() => expect(screen.getByTestId("space-error")).toBeInTheDocument());
    expect(screen.getByTestId("space-error")).toHaveTextContent("the profile could not be resolved");
  });

  /// The known folders are the user's real ones: there is nothing for the
  /// sandbox to stand in for, and the screen says so rather than offering a
  /// button that would be refused.
  it("refuses to measure while a sandbox is active", () => {
    render(<SpacePanel sandbox={SANDBOX} />);
    expect(screen.getByTestId("space-sandbox-notice")).toHaveTextContent(
      "Unavailable while the sandbox is active.",
    );
    expect(screen.queryByRole("button", { name: "Measure" })).not.toBeInTheDocument();
    expect(api.spaceScan).not.toHaveBeenCalled();
  });

  it("searches without changing the original reveal index", async () => {
    const user = userEvent.setup();
    render(<SpacePanel />);
    await measure();
    await user.type(screen.getByRole("searchbox"), "HOLIDAY");
    expect(screen.queryByTestId("space-file-0")).toBeNull();
    expect(screen.getByTestId("space-file-1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reveal holiday.raw in Explorer" }));
    expect(api.spaceReveal).toHaveBeenCalledWith("file", 1, 1);
    await user.clear(screen.getByRole("searchbox"));
    await user.type(screen.getByRole("searchbox"), "no such file");
    expect(screen.getByTestId("space-no-matches")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(screen.getByTestId("space-file-0")).toBeInTheDocument();
  });

  it("measures a root by its stable handle and restores the overview when clicked again", async () => {
    const user = userEvent.setup();
    api.spaceScan.mockResolvedValue({
      ...RESULT,
      files: [...RESULT.files, { index: 2, path: "C:\\Users\\T\\Downloads-old\\backup.zip", bytes: 300, modified: null }],
    });
    render(<SpacePanel />);
    await measure();
    await user.click(screen.getByRole("button", { name: "Downloads" }));
    expect(screen.getByTestId("space-file-0")).toBeInTheDocument();
    expect(screen.queryByTestId("space-file-1")).toBeNull();
    expect(screen.queryByTestId("space-file-2")).toBeNull();
    expect(screen.getByTestId("space-folder-0")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Downloads" }));
    expect(screen.getByTestId("space-file-1")).toBeInTheDocument();
  });

  it("finds files absent from the overview and explores a discovered folder with fresh handles", async () => {
    const localFile = { index: 0, path: String.raw`C:\Users\T\Downloads\archive\small.txt`, bytes: 64, modified: null };
    api.spaceExplore.mockResolvedValueOnce({ ...RESULT, scan_id: 2, scope: RESULT.roots[0], files: [localFile] })
      .mockResolvedValueOnce({ ...RESULT, scan_id: 3, scope: { ...RESULT.roots[0], path: RESULT.folders[0].path, bytes: 64, files: 1 }, files: [localFile], folders: [] });
    render(<SpacePanel />);
    await measure();
    expect(screen.queryByText(localFile.path)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Downloads" }));
    expect(api.spaceExplore).toHaveBeenCalledWith(1, "root", 0, expect.any(String));
    await screen.findByText(localFile.path);
    await userEvent.click(screen.getByRole("button", { name: "Reveal small.txt in Explorer" }));
    expect(api.spaceReveal).toHaveBeenLastCalledWith("file", 0, 2);
    await userEvent.click(screen.getByRole("button", { name: "Measure archive" }));
    expect(api.spaceExplore).toHaveBeenLastCalledWith(2, "folder", 0, expect.any(String));
    await screen.findByTestId("space-scope");
    expect(screen.getByTestId("space-scope")).toHaveTextContent(RESULT.folders[0].path);
    expect(screen.getByTestId("space-total")).toHaveTextContent("64 B");
    await userEvent.click(screen.getByRole("button", { name: "Reveal small.txt in Explorer" }));
    expect(api.spaceReveal).toHaveBeenLastCalledWith("file", 0, 3);
  });

  it("hides old handles and reports busy while a folder is being measured", async () => {
    let finish!: (value: SpaceResult) => void;
    const onBusyChange = vi.fn();
    api.spaceExplore.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<SpacePanel onBusyChange={onBusyChange} />);
    await measure();
    await userEvent.click(screen.getByRole("button", { name: "Measure archive" }));
    expect(screen.queryByRole("button", { name: "Reveal installer.iso in Explorer" })).toBeNull();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    await act(async () => { finish({ ...RESULT, scan_id: 2, scope: RESULT.roots[0] }); });
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });

  it("sorts filenames while keeping Explorer handles stable", async () => {
    const user = userEvent.setup();
    render(<SpacePanel />);
    await measure();
    await user.selectOptions(screen.getByLabelText("Sort results"), "name");
    expect(screen.getAllByTestId(/^space-file-\d+$/).map((row) => row.getAttribute("data-testid")))
      .toEqual(["space-file-1", "space-file-0"]);
    await user.click(screen.getByRole("button", { name: "Reveal holiday.raw in Explorer" }));
    expect(api.spaceReveal).toHaveBeenCalledWith("file", 1, 1);
    await user.selectOptions(screen.getByLabelText("Sort results"), "modified");
    expect(screen.getAllByTestId(/^space-file-\d+$/).map((row) => row.getAttribute("data-testid")))
      .toEqual(["space-file-0", "space-file-1"]);
  });

  it("hides old Explorer handles until a new measurement finishes", async () => {
    const user = userEvent.setup();
    const onBusyChange = vi.fn();
    let finish!: (value: typeof RESULT) => void;
    render(<SpacePanel onBusyChange={onBusyChange} />);
    await measure();
    api.spaceScan.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await user.click(screen.getByRole("button", { name: "Measure" }));
    expect(screen.queryByRole("button", { name: "Reveal installer.iso in Explorer" })).toBeNull();
    expect(screen.getByRole("button", { name: "Measuring…" })).toBeDisabled();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    await act(async () => { finish(RESULT); });
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(screen.getByTestId("space-file-0")).toBeInTheDocument();
  });

  it("exposes the measurement as a progress bar with its value", async () => {
    const user = userEvent.setup();
    api.spaceScan.mockReturnValue(new Promise(() => {}));
    render(<SpacePanel />);
    await user.click(screen.getByRole("button", { name: "Measure" }));
    const bar = screen.getByRole("progressbar", { name: "Measuring…" });
    expect(bar).not.toHaveAttribute("aria-valuenow");
    act(() => emitSpace({ done: 1, total: 3, root: "downloads", total_bytes: 1024 }));
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(bar).toHaveAttribute("aria-valuenow", "33");
  });

  it("stops a measurement on Cancel and keeps the last result, without an error", async () => {
    const user = userEvent.setup();
    render(<SpacePanel />);
    await measure();
    let reject!: (reason: unknown) => void;
    api.spaceScan.mockReturnValue(new Promise((_, no) => { reject = no; }));
    api.cancelOperation.mockImplementation(async () => {
      reject("operation-cancelled");
      return true;
    });
    await user.click(screen.getByRole("button", { name: "Measure" }));
    const operationId = api.spaceScan.mock.lastCall?.[0];
    expect(operationId).toEqual(expect.any(String));

    await user.click(screen.getByRole("button", { name: "Cancel operation" }));
    expect(api.cancelOperation).toHaveBeenCalledWith(operationId);
    await waitFor(() => expect(screen.getByRole("button", { name: "Measure" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Cancel operation" })).toBeNull();
    // The rows of the last complete measurement are back, and still usable.
    expect(screen.getByTestId("space-file-0")).toBeInTheDocument();
    expect(screen.queryByTestId("space-error")).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
    expect(screen.getByTestId("space-announcement")).toHaveTextContent("Measurement cancelled.");
    expect(toast.info).toHaveBeenCalledWith("Measurement cancelled. The previous results, if any, are unchanged.");
  });

  it("refuses to start a measurement while another engine operation is active", async () => {
    render(<SpacePanel operationDisabled />);
    expect(screen.getByRole("button", { name: "Measure" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Measure" }));
    expect(api.spaceScan).not.toHaveBeenCalled();
  });

  it("resets a location that is absent from a new measurement", async () => {
    const user = userEvent.setup();
    render(<SpacePanel />);
    await measure();
    await user.selectOptions(screen.getByLabelText("Location"), "downloads");
    api.spaceScan.mockResolvedValue({
      ...RESULT,
      roots: [RESULT.roots[1]],
      files: [RESULT.files[1]],
      folders: [],
    });
    await user.click(screen.getByRole("button", { name: "Measure" }));
    await screen.findByTestId("space-file-1");
    expect(screen.getByLabelText("Location")).toHaveValue("all");
    expect(screen.getByTestId("space-file-1")).toHaveTextContent("holiday.raw");
  });

  it("reads in French, dates and byte units included", async () => {
    localStorage.setItem(LANGUAGE_KEY, "fr");
    render(
      <I18nProvider>
        <SpacePanel />
      </I18nProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Mesurer" }));
    await waitFor(() => expect(screen.getByTestId("space-files")).toBeInTheDocument());

    expect(
      screen.getByRole("heading", { name: "Fichiers les plus volumineux" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Dossiers les plus volumineux" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("space-root-downloads")).toHaveTextContent("Téléchargements");
    expect(screen.getByTestId("space-file-0")).toHaveTextContent("4 mai 2023");
    expect(screen.getByTestId("space-total")).toHaveTextContent("Mo");
    expect(
      screen.getByRole("button", { name: "Afficher installer.iso dans l’Explorateur" }),
    ).toBeInTheDocument();
  });
});

describe("baseName", () => {
  it("keeps the last segment, trailing separator or not", () => {
    expect(baseName(String.raw`C:\Users\T\Downloads\a.iso`)).toBe("a.iso");
    expect(baseName("C:\\Users\\T\\Downloads\\")).toBe("Downloads");
    expect(baseName("a.iso")).toBe("a.iso");
  });
});
