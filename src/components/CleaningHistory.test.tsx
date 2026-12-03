import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readCleanHistory, recordCleanHistory } from "@/lib/clean-history";
import { I18nProvider, LANGUAGE_KEY } from "@/i18n";
import { CleaningHistory } from "./CleaningHistory";

const START = new Date("2026-10-01T10:00:00.000Z");
const END = new Date("2026-10-01T10:00:02.500Z");
function record(sandbox = false, cancelled = false) {
  recordCleanHistory({ deleted: 12, freed_bytes: 1024, recycled_bytes: 4096, skipped: [{ path: "Alice/private.txt", reason: "Alice's error" }] },
    "auto", START, END, sandbox, cancelled ? "cancelled" : "completed");
}

beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("CleaningHistory", () => {
  it("shows mode, duration, skipped count, and separate permanent and recycled amounts", async () => {
    record();
    const user = userEvent.setup();
    render(<CleaningHistory />);
    await user.click(screen.getByText("Cleanup history", { selector: "summary" }));
    const table = screen.getByRole("table", { name: "Cleanup history" });
    expect(within(table).getByText("2.5 s")).toBeInTheDocument();
    expect(within(table).getByText("12")).toBeInTheDocument();
    expect(within(table).getByText("1")).toBeInTheDocument();
    expect(within(table).getByText("1 KB")).toBeInTheDocument();
    expect(within(table).getByText("4 KB")).toBeInTheDocument();
    expect(within(table).getByText("Completed")).toBeInTheDocument();
    expect(table).not.toHaveTextContent("Alice");
  });

  it("refreshes for a completed operation and labels cancelled totals as partial", async () => {
    const user = userEvent.setup();
    const view = render(<CleaningHistory revision={0} />);
    await user.click(screen.getByText("Cleanup history", { selector: "summary" }));
    expect(screen.getByText("No cleanup recorded yet.")).toBeInTheDocument();
    record(false, true);
    view.rerender(<CleaningHistory revision={1} />);
    expect(screen.getByText("Cancelled — partial result")).toBeInTheDocument();
  });

  it("copies anonymized JSON and clears only the current profile history", async () => {
    record();
    record(true);
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    render(<CleaningHistory />);
    await user.click(screen.getByText("Cleanup history", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Copy anonymized JSON" }));
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0][0]).not.toMatch(/Alice|private|path|reason/);
    expect(JSON.parse(write.mock.calls[0][0]).entries[0].duration_ms).toBe(2500);
    expect(screen.getByRole("status")).toHaveTextContent("History copied.");
    await user.click(screen.getByRole("button", { name: "Clear history" }));
    expect(readCleanHistory()).toEqual([]);
    expect(readCleanHistory(true)).toHaveLength(1);
    expect(screen.getByText("No cleanup recorded yet.")).toBeInTheDocument();
  });

  it("reports a refused clipboard without removing the history", async () => {
    record();
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    render(<CleaningHistory />);
    await user.click(screen.getByText("Cleanup history", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Copy anonymized JSON" }));
    expect(screen.getByRole("alert")).toHaveTextContent("The clipboard is unavailable.");
    expect(readCleanHistory()).toHaveLength(1);
  });

  it("refuses to clear during a clean and surfaces a local-storage error afterward", async () => {
    record();
    const user = userEvent.setup();
    const view = render(<CleaningHistory disabled />);
    await user.click(screen.getByText("Cleanup history", { selector: "summary" }));
    expect(screen.getByRole("button", { name: "Clear history" })).toBeDisabled();
    view.rerender(<CleaningHistory />);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("denied"); });
    await user.click(screen.getByRole("button", { name: "Clear history" }));
    expect(screen.getByRole("alert")).toHaveTextContent("could not be saved or cleared");
    expect(readCleanHistory()).toHaveLength(1);
  });

  it("uses French formatting and keeps profile data separate after a switch", async () => {
    localStorage.setItem(LANGUAGE_KEY, "fr");
    record();
    const user = userEvent.setup();
    const view = render(<I18nProvider><CleaningHistory /></I18nProvider>);
    await user.click(screen.getByText("Historique des nettoyages", { selector: "summary" }));
    expect(screen.getByText("2,5 s")).toBeInTheDocument();
    expect(screen.getByText("Terminé")).toBeInTheDocument();
    view.rerender(<I18nProvider><CleaningHistory sandbox /></I18nProvider>);
    await user.click(screen.getByText("Historique des nettoyages", { selector: "summary" }));
    expect(screen.getByText("Aucun nettoyage enregistré.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
