import type { I18n, Language, TranslationKey } from "@/i18n";
import type { RuleSummary } from "@/lib/api";

/// The interface language covers the chrome only; a rule's label, note and
/// category come from `src-tauri/rules.toml` (native rules) or Winapp2
/// (community rules, always English). These three helpers are the single
/// place that picks the French field when one exists and the UI is French,
/// falling back to English otherwise — everywhere a rule's text reaches the
/// screen or a live region goes through them, so a Winapp2 rule (no French
/// fields) reads the same in both languages.

export function ruleLabel(
  rule: Pick<RuleSummary, "label" | "label_fr">,
  locale: Language,
): string {
  return (locale === "fr" && rule.label_fr) || rule.label;
}

export function ruleDescription(rule: RuleSummary, locale: Language): string | null {
  return (locale === "fr" && rule.description_fr) || rule.note;
}

export function ruleCategory(rule: RuleSummary, locale: Language): string {
  return (locale === "fr" && rule.category_fr) || rule.category;
}

/// The sentence each of `src-tauri/src/rules.rs`'s `UNAVAILABLE_*` codes
/// becomes. Every one of them names the variable. A `Map`, so a code that
/// happens to spell an `Object.prototype` member finds nothing.
const UNAVAILABLE = new Map<string, TranslationKey>([
  ["variable-missing", "rules.unavailable.variable-missing"],
  ["outside-profile", "rules.unavailable.outside-profile"],
  ["unsafe-variable", "rules.unavailable.unsafe-variable"],
]);

/// Why a rule is greyed out, in the interface language. Unlike the label, this
/// is not rule data but the back end explaining the machine, so it is never
/// the English `unavailable_reason` itself: that stays for a tooltip. A
/// missing or unknown code, or a code without its variable, reads as the
/// generic sentence, which is true either way.
export function unavailableMessage(
  rule: Pick<RuleSummary, "unavailable_code" | "unavailable_var">,
  t: I18n["t"],
): string {
  const key = rule.unavailable_code ? UNAVAILABLE.get(rule.unavailable_code) : undefined;
  return key && rule.unavailable_var
    ? t(key, { var: rule.unavailable_var })
    : t("rules.unavailable.other");
}
