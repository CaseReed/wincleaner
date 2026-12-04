import { describe, it, expect, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { I18nProvider, LANGUAGE_KEY, useI18n, type I18n } from "@/i18n";
import { unavailableMessage } from "./rule-i18n";

function english(): I18n {
  return renderHook(() => useI18n()).result.current;
}

function french(): I18n {
  window.localStorage.setItem(LANGUAGE_KEY, "fr");
  return renderHook(() => useI18n(), { wrapper: I18nProvider }).result.current;
}

describe("unavailableMessage", () => {
  afterEach(() => {
    window.localStorage.removeItem(LANGUAGE_KEY);
  });

  /// One sentence per `src-tauri/src/rules.rs` `UNAVAILABLE_*` code, each
  /// naming the variable, in both languages.
  it.each([
    [
      "variable-missing",
      "APPDATA",
      "Unavailable on this machine: the %APPDATA% environment variable is not defined.",
      "Indisponible sur cette machine : la variable d’environnement %APPDATA% n’est pas définie.",
    ],
    [
      "outside-profile",
      "TEMP",
      "Unavailable on this machine: %TEMP% points outside your user profile.",
      "Indisponible sur cette machine : %TEMP% pointe hors de votre profil utilisateur.",
    ],
    [
      "unsafe-variable",
      "LOCALAPPDATA",
      "Unavailable on this machine: %LOCALAPPDATA% points to a folder that is not safe to clean from (your profile itself, a personal folder, another variable’s folder, or a path written in an unusual form).",
      "Indisponible sur cette machine : %LOCALAPPDATA% désigne un dossier à partir duquel il n’est pas sûr de nettoyer (votre profil lui-même, un dossier personnel, le dossier d’une autre variable ou un chemin écrit sous une forme inhabituelle).",
    ],
  ])("turns the %s code into its sentence", (code, variable, en, fr) => {
    const rule = { unavailable_code: code, unavailable_var: variable };
    expect(unavailableMessage(rule, english().t)).toBe(en);
    expect(unavailableMessage(rule, french().t)).toBe(fr);
  });

  /// An older back end sends no code, a newer one may send a code this build
  /// does not know: neither falls back to the English reason.
  it.each([
    ["no code", {}],
    ["a null code", { unavailable_code: null, unavailable_var: "TEMP" }],
    ["an unknown code", { unavailable_code: "something-new", unavailable_var: "TEMP" }],
    ["a code without its variable", { unavailable_code: "outside-profile", unavailable_var: null }],
    ["a prototype member", { unavailable_code: "toString", unavailable_var: "TEMP" }],
  ])("says only that the rule is unavailable for %s", (_, rule) => {
    expect(unavailableMessage(rule, english().t)).toBe("Unavailable on this machine.");
    expect(unavailableMessage(rule, french().t)).toBe("Indisponible sur cette machine.");
  });
});
