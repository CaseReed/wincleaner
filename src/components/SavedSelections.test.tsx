import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RuleSummary } from "@/lib/api";
import { readSavedSelections, saveSelection } from "@/lib/saved-selections";
import { I18nProvider, LANGUAGE_KEY } from "@/i18n";
import { SavedSelections } from "./SavedSelections";

function rule(id: string, unavailable_reason: string | null = null): RuleSummary {
  return {
    id, unavailable_reason, category: "Windows", label: id, risk: "low", kind: "files",
    default_checked: true, note: null, label_fr: null, description_fr: null, category_fr: null,
  };
}

const RULES = [rule("windows.temp"), rule("chrome.cache"), rule("new.rule"), rule("old.rule", "unavailable")];

beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe("SavedSelections", () => {
  it("saves the current selection and explicitly replaces the checked rules on load", async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<SavedSelections rules={RULES} selected={new Set(["windows.temp"])} onApply={onApply} />);
    await user.click(screen.getByText("Saved selections"));
    await user.type(screen.getByLabelText("Selection name"), "Weekly");
    await user.click(screen.getByRole("button", { name: "Save selection" }));
    expect(readSavedSelections()).toEqual([{ name: "Weekly", ruleIds: ["windows.temp"] }]);
    expect(onApply).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Load selection" }));
    expect(onApply).toHaveBeenCalledExactlyOnceWith(new Set(["windows.temp"]));
    expect(screen.getByRole("status")).toHaveTextContent("1 rule selected · 0 no longer in the catalogue · 0 unavailable");
    await user.click(screen.getByRole("button", { name: "Delete selection" }));
    expect(readSavedSelections()).toEqual([]);
    expect(screen.getByText("No saved selection yet.")).toBeInTheDocument();
  });

  it("reports missing and unavailable rules when the catalogue changed", async () => {
    saveSelection("Older apps", ["windows.temp", "removed.rule", "old.rule"]);
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<SavedSelections rules={RULES} selected={new Set(["new.rule"])} onApply={onApply} />);
    await user.click(screen.getByText("Saved selections"));
    await user.selectOptions(screen.getByLabelText("Choose a saved selection"), "Older apps");
    await user.click(screen.getByRole("button", { name: "Load selection" }));
    expect(onApply).toHaveBeenCalledWith(new Set(["windows.temp"]));
    expect(screen.getByRole("status")).toHaveTextContent("1 rule selected · 1 no longer in the catalogue · 1 unavailable");
  });

  it("drops the status line once the checked rules no longer match it", async () => {
    saveSelection("Weekly", ["windows.temp"]);
    const user = userEvent.setup();
    const onApply = vi.fn();
    const { rerender } = render(<SavedSelections rules={RULES} selected={new Set(["chrome.cache"])} onApply={onApply} />);
    await user.click(screen.getByText("Saved selections"));
    await user.selectOptions(screen.getByLabelText("Choose a saved selection"), "Weekly");
    await user.click(screen.getByRole("button", { name: "Load selection" }));
    // The parent applies the loaded selection: the line still describes it.
    rerender(<SavedSelections rules={RULES} selected={new Set(["windows.temp"])} onApply={onApply} />);
    expect(screen.getByRole("status")).toHaveTextContent("1 rule selected");
    // "Deselect all" elsewhere on the screen: the line is about another selection.
    rerender(<SavedSelections rules={RULES} selected={new Set()} onApply={onApply} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("makes replacement explicit when saving under an existing name", async () => {
    saveSelection("Weekly", ["windows.temp"]);
    const user = userEvent.setup();
    render(<SavedSelections rules={RULES} selected={new Set(["chrome.cache"])} onApply={vi.fn()} />);
    await user.click(screen.getByText("Saved selections"));
    await user.type(screen.getByLabelText("Selection name"), "weekly");
    await user.click(screen.getByRole("button", { name: "Update selection" }));
    expect(readSavedSelections()).toEqual([{ name: "weekly", ruleIds: ["chrome.cache"] }]);
  });

  it("does not apply or change selections during an operation", async () => {
    saveSelection("Weekly", ["windows.temp"]);
    const user = userEvent.setup();
    const onApply = vi.fn();
    const view = render(<SavedSelections rules={RULES} selected={new Set()} onApply={onApply} />);
    await user.click(screen.getByText("Saved selections"));
    await user.selectOptions(screen.getByLabelText("Choose a saved selection"), "Weekly");
    view.rerender(<SavedSelections rules={RULES} selected={new Set()} onApply={onApply} disabled />);
    expect(screen.getByLabelText("Selection name")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Load selection" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete selection" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Load selection" }));
    expect(onApply).not.toHaveBeenCalled();
  });

  it("resets the form and saved list when changing profiles", async () => {
    saveSelection("Real", ["windows.temp"]);
    saveSelection("Synthetic", ["chrome.cache"], true);
    const user = userEvent.setup();
    const view = render(<SavedSelections rules={RULES} selected={new Set()} onApply={vi.fn()} />);
    await user.click(screen.getByText("Saved selections"));
    await user.type(screen.getByLabelText("Selection name"), "unfinished");
    view.rerender(<SavedSelections rules={RULES} selected={new Set()} onApply={vi.fn()} sandbox />);
    await user.click(screen.getByText("Saved selections"));
    expect(screen.getByLabelText("Selection name")).toHaveValue("");
    expect(screen.queryByRole("option", { name: "Real" })).toBeNull();
    expect(screen.getByRole("option", { name: "Synthetic" })).toBeInTheDocument();
    expect(screen.getByText("Sandbox data is kept separately from your real profile.")).toBeInTheDocument();
  });

  it("surfaces persistence failure without claiming a save", async () => {
    const user = userEvent.setup();
    render(<SavedSelections rules={RULES} selected={new Set()} onApply={vi.fn()} />);
    await user.click(screen.getByText("Saved selections"));
    await user.type(screen.getByLabelText("Selection name"), "Weekly");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    await user.click(screen.getByRole("button", { name: "Save selection" }));
    expect(screen.getByRole("alert")).toHaveTextContent("could not be saved");
    expect(screen.queryByRole("option", { name: "Weekly" })).toBeNull();
  });

  it("uses French labels and reconciliation feedback", async () => {
    localStorage.setItem(LANGUAGE_KEY, "fr");
    saveSelection("Hebdomadaire", ["windows.temp", "removed.rule"]);
    const user = userEvent.setup();
    render(<I18nProvider><SavedSelections rules={RULES} selected={new Set()} onApply={vi.fn()} /></I18nProvider>);
    await user.click(screen.getByText("Sélections enregistrées"));
    await user.selectOptions(screen.getByLabelText("Choisir une sélection enregistrée"), "Hebdomadaire");
    await user.click(screen.getByRole("button", { name: "Charger la sélection" }));
    expect(screen.getByRole("status")).toHaveTextContent("1 règle sélectionnée · 1 absente du catalogue · 0 indisponible");
  });
});
