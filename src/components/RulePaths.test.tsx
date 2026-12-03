import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PathPage, ScanResult } from "@/lib/api";

const { scanPaths } = vi.hoisted(() => ({ scanPaths: vi.fn() }));
vi.mock("@/lib/api", () => ({ scanPaths }));
import { RulePaths } from "./RulePaths";

const RESULT: ScanResult = {
  scan_id: 9, rule_id: "temp", file_count: 205, path_count: 205,
  total_bytes: 2050, paths: [], skipped: 0,
};
function page(offset: number, total = 205, prefix = "old"): PathPage {
  return { offset, total, rows: Array.from({ length: Math.min(100, total - offset) }, (_, n) => ({
    index: offset + n, path: `C:\\sandbox\\${prefix}-${offset + n}.tmp`, bytes: 10,
  })) };
}

describe("RulePaths", () => {
  beforeEach(() => { scanPaths.mockReset().mockImplementation((_scanId, _ruleId, offset) => Promise.resolve(page(offset))); });

  it("loads at most one page and sends original indices from subsequent pages", async () => {
    const user = userEvent.setup();
    const onExclude = vi.fn();
    render(<RulePaths result={RESULT} label="Temporary files" disabled={false} onExclude={onExclude} />);
    await screen.findByTestId("exclude-file-temp-99");
    expect(screen.getAllByRole("listitem")).toHaveLength(100);
    expect(scanPaths).toHaveBeenCalledExactlyOnceWith(9, "temp", 0);
    expect(screen.queryByTestId("exclude-file-temp-100")).toBeNull();
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(await screen.findByTestId("exclude-file-temp-105"));
    expect(onExclude).toHaveBeenLastCalledWith("temp", 105, "file", false);
    expect(screen.queryByTestId("exclude-file-temp-0")).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: "Protect across all cleaning rules" }));
    await user.click(screen.getByTestId("exclude-folder-temp-105"));
    expect(onExclude).toHaveBeenLastCalledWith("temp", 105, "folder", true);
    await user.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByTestId("exclude-file-temp-204");
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("201–205 of 205");
  });

  it("ignores late path replies belonging to an older scan", async () => {
    let finishOld!: (value: PathPage) => void;
    scanPaths.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValueOnce(page(0, 1, "new"));
    const props = { label: "Temporary files", disabled: false, onExclude: vi.fn() };
    const { rerender } = render(<RulePaths {...props} result={RESULT} />);
    rerender(<RulePaths {...props} result={{ ...RESULT, scan_id: 10, path_count: 1 }} />);
    expect(await screen.findByText("C:\\sandbox\\new-0.tmp")).toBeInTheDocument();
    await act(async () => finishOld(page(0)));
    expect(screen.queryByText("C:\\sandbox\\old-0.tmp")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("shows a stale preview message without exclusion actions when page validation fails", async () => {
    scanPaths.mockRejectedValue("stale-analysis");
    render(<RulePaths result={RESULT} label="Temporary files" disabled={false} onExclude={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Analyze again before cleaning");
    expect(screen.queryByTestId("exclude-file-temp-0")).toBeNull();
  });

  it("disables protection and page changes while another operation is active", async () => {
    const user = userEvent.setup();
    const onExclude = vi.fn();
    render(<RulePaths result={RESULT} label="Temporary files" disabled onExclude={onExclude} />);
    const protect = await screen.findByTestId("exclude-file-temp-0");
    expect(protect).toBeDisabled();
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    await user.click(protect);
    expect(onExclude).not.toHaveBeenCalled();
    await waitFor(() => expect(scanPaths).toHaveBeenCalledTimes(1));
  });
});
