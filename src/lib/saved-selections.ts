import type { RuleSummary } from "@/lib/api";

export const SAVED_SELECTIONS_KEY = "wincleaner.savedSelections.v1";
export const MAX_SAVED_SELECTIONS = 20;
export const MAX_SELECTION_NAME = 60;
const MAX_RULES = 5_000;
const MAX_STORAGE_LENGTH = 4_000_000;

export interface SavedSelection {
  name: string;
  ruleIds: string[];
}

export type SaveSelectionResult =
  | { ok: true; selections: SavedSelection[] }
  | { ok: false; error: "invalid" | "limit" | "storage" };

function key(sandbox: boolean): string {
  return sandbox ? `${SAVED_SELECTIONS_KEY}.sandbox` : SAVED_SELECTIONS_KEY;
}

export function selectionName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

function nameKey(name: string): string {
  return selectionName(name).toLowerCase();
}

function isRuleId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && /^[a-z0-9._-]+$/.test(value);
}

function parseSelection(value: unknown): SavedSelection | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.name !== "string") return null;
  const name = selectionName(row.name);
  if (!name || name.length > MAX_SELECTION_NAME || /[\u0000-\u001f\u007f]/.test(name)) return null;
  if (!Array.isArray(row.ruleIds) || row.ruleIds.length > MAX_RULES || !row.ruleIds.every(isRuleId)) return null;
  return { name, ruleIds: [...new Set(row.ruleIds)] };
}

function decodeSelections(raw: string | null): SavedSelection[] {
  try {
    if (!raw || raw.length > MAX_STORAGE_LENGTH) return [];
    const data: unknown = JSON.parse(raw);
    if (typeof data !== "object" || data === null) return [];
    const { version, selections } = data as Record<string, unknown>;
    if (version !== 1 || !Array.isArray(selections)) return [];
    const names = new Set<string>();
    return selections.slice(0, MAX_SAVED_SELECTIONS).flatMap((row: unknown) => {
      const selection = parseSelection(row);
      if (!selection || names.has(nameKey(selection.name))) return [];
      names.add(nameKey(selection.name));
      return [selection];
    });
  } catch {
    return [];
  }
}

export function readSavedSelections(sandbox = false): SavedSelection[] {
  try {
    return decodeSelections(localStorage.getItem(key(sandbox)));
  } catch {
    return [];
  }
}

function writeSelections(selections: SavedSelection[], sandbox: boolean): boolean {
  try {
    const raw = JSON.stringify({ version: 1, selections });
    if (raw.length > MAX_STORAGE_LENGTH) return false;
    localStorage.setItem(key(sandbox), raw);
    return true;
  } catch {
    return false;
  }
}

/** A named selection stores exactly these ids. New catalogue rules never join it. */
export function saveSelection(name: string, ruleIds: Iterable<string>, sandbox = false): SaveSelectionResult {
  const selection = parseSelection({ name, ruleIds: [...ruleIds] });
  if (!selection) return { ok: false, error: "invalid" };
  try {
    // A failed read must not overwrite selections we could not inspect.
    const selections = decodeSelections(localStorage.getItem(key(sandbox)));
    const existing = selections.findIndex((row) => nameKey(row.name) === nameKey(selection.name));
    if (existing < 0 && selections.length >= MAX_SAVED_SELECTIONS) return { ok: false, error: "limit" };
    if (existing < 0) selections.push(selection);
    else selections[existing] = selection;
    return writeSelections(selections, sandbox)
      ? { ok: true, selections }
      : { ok: false, error: "storage" };
  } catch {
    return { ok: false, error: "storage" };
  }
}

export function removeSavedSelection(name: string, sandbox = false): boolean {
  try {
    const selections = decodeSelections(localStorage.getItem(key(sandbox)));
    return writeSelections(selections.filter((row) => nameKey(row.name) !== nameKey(name)), sandbox);
  } catch {
    return false;
  }
}

/** Reconcile on every load, including rules now hidden by community detection. */
export function reconcileSelection(
  selection: SavedSelection,
  rules: Pick<RuleSummary, "id" | "unavailable_reason">[],
): { selected: Set<string>; removed: number; unavailable: number } {
  const catalogue = new Map(rules.map((rule) => [rule.id, rule]));
  const selected = new Set<string>();
  let removed = 0;
  let unavailable = 0;
  for (const id of new Set(selection.ruleIds)) {
    const rule = catalogue.get(id);
    if (!rule) removed += 1;
    else if (rule.unavailable_reason !== null) unavailable += 1;
    else selected.add(id);
  }
  return { selected, removed, unavailable };
}
