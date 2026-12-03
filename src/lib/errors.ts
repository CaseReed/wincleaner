import { toast } from "sonner";
import type { I18n, Params, TranslationKey } from "@/i18n";
import { EXCLUSION_RULE_ROOT, OPERATION_IN_PROGRESS } from "@/lib/api";

/// The stable codes the back end rejects with, rather than a sentence, and
/// what each one says in the interface language.
const KNOWN_CODES: Record<string, TranslationKey> = {
  [OPERATION_IN_PROGRESS]: "errors.busy",
  "stale-analysis": "analysis.stale",
  [EXCLUSION_RULE_ROOT]: "exclusions.rootFolder",
};

export interface ErrorMessage {
  message: string;
  /// The back end's own words, for a rejection that is not a known code.
  description?: string;
}

/// A rejected back-end call, worded for the user. A known code gets its own
/// sentence. Anything else is a sentence the back end wrote, in English (an
/// I/O error, a refusal it words itself): the user reads `fallback` in their
/// language, and the raw text stays as the detail a bug report needs.
export function describeError(
  err: unknown,
  t: I18n["t"],
  fallback: TranslationKey,
  params?: Params,
): ErrorMessage {
  const raw = String(err);
  const known = KNOWN_CODES[raw];
  if (known) return { message: t(known) };
  const message = t(fallback, params);
  return raw ? { message, description: raw } : { message };
}

/// `describeError`, shown as an error toast.
export function toastError(
  err: unknown,
  t: I18n["t"],
  fallback: TranslationKey,
  params?: Params,
): void {
  const { message, description } = describeError(err, t, fallback, params);
  if (description) toast.error(message, { description });
  else toast.error(message);
}
