import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { toast } from "sonner";
import { I18nProvider, LANGUAGE_KEY, useI18n, type I18n } from "@/i18n";
import { describeError, toastError } from "./errors";

function english(): I18n {
  return renderHook(() => useI18n()).result.current;
}

function french(): I18n {
  window.localStorage.setItem(LANGUAGE_KEY, "fr");
  return renderHook(() => useI18n(), { wrapper: I18nProvider }).result.current;
}

describe("describeError", () => {
  afterEach(() => {
    window.localStorage.removeItem(LANGUAGE_KEY);
  });

  it("says a known code in the interface language, with nothing raw", () => {
    expect(describeError("operation-in-progress", english().t, "sandbox.createFailed")).toEqual({
      message: "Another operation is running. Try again once it has finished.",
    });
    expect(describeError("operation-in-progress", french().t, "sandbox.createFailed")).toEqual({
      message: "Une autre opération est en cours. Réessayez une fois qu’elle sera terminée.",
    });
  });

  it("maps the stale-analysis and rule-root codes to their own advice", () => {
    const { t } = english();
    expect(describeError("stale-analysis", t, "exclusions.addFailed").message).toBe(
      "The preview has changed. Analyze again before cleaning.",
    );
    expect(describeError("exclusion-is-rule-root", t, "exclusions.addFailed").message).toBe(
      "This folder is the rule’s own root: uncheck the rule instead of excluding it.",
    );
  });

  it("keeps a back-end sentence only as the detail under a translated one", () => {
    const raw = "A sandbox is already active. Leave it before creating another.";
    expect(describeError(raw, french().t, "sandbox.createFailed")).toEqual({
      message: "Le bac à sable n’a pas pu être créé.",
      description: raw,
    });
  });

  it("fills the fallback's parameters", () => {
    expect(
      describeError("Access is denied. (os error 5)", english().t, "startup.changeFailed", {
        name: "OneDrive",
      }),
    ).toEqual({ message: "OneDrive could not be changed", description: "Access is denied. (os error 5)" });
  });
});

describe("toastError", () => {
  it("passes the detail as the toast's description, and only when there is one", () => {
    const { t } = english();
    toastError("io error", t, "exclusions.removeFailed");
    expect(toast.error).toHaveBeenLastCalledWith("This exclusion could not be removed.", {
      description: "io error",
    });
    toastError("operation-in-progress", t, "exclusions.removeFailed");
    expect(toast.error).toHaveBeenLastCalledWith(
      "Another operation is running. Try again once it has finished.",
    );
  });
});
