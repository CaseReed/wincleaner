import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { useI18n, type TranslationKey } from "@/i18n";
import type { RuleSummary } from "@/lib/api";
import {
  MAX_SELECTION_NAME,
  readSavedSelections,
  reconcileSelection,
  removeSavedSelection,
  saveSelection,
  selectionName,
} from "@/lib/saved-selections";

interface SavedSelectionsProps {
  rules: RuleSummary[];
  selected: Set<string>;
  onApply: (selected: Set<string>) => void;
  sandbox?: boolean;
  disabled?: boolean;
}

function selectionKey(ids: Set<string>): string {
  return [...ids].sort().join("\n");
}

/** Switching profiles discards the open form as well as its stored list. */
export function SavedSelections(props: SavedSelectionsProps) {
  return <SelectionFields key={props.sandbox ? "sandbox" : "profile"} {...props} />;
}

function SelectionFields({ rules, selected, onApply, sandbox = false, disabled = false }: SavedSelectionsProps) {
  const { t, tn } = useI18n();
  const inputId = useId();
  const [selections, setSelections] = useState(() => readSavedSelections(sandbox));
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState("");
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  // The selections the message describes: the one on screen when it was
  // written and, after a load, the one that load applied. Once the checked
  // rules differ from both, "6 rules selected" is about another selection.
  const [messageFor, setMessageFor] = useState<string[]>([]);
  const active = selections.find((selection) => selection.name === chosen);
  const replacing = selections.some((selection) => selection.name.toLowerCase() === selectionName(name).toLowerCase());

  function announce(text: string, error = false, applied?: Set<string>) {
    setFailed(error);
    setMessage(text);
    setMessageFor(applied ? [selectionKey(selected), selectionKey(applied)] : [selectionKey(selected)]);
  }

  function save() {
    if (disabled) return;
    const result = saveSelection(name, selected, sandbox);
    if (!result.ok) {
      const key: TranslationKey = `savedSelections.error.${result.error}`;
      announce(t(key), true);
      return;
    }
    setSelections(result.selections);
    setChosen(selectionName(name));
    setName("");
    announce(t("savedSelections.saved"));
  }

  function load() {
    if (disabled || !active) return;
    const reconciled = reconcileSelection(active, rules);
    onApply(reconciled.selected);
    announce(t("savedSelections.loaded", {
      selected: tn("savedSelections.loadedSelected", reconciled.selected.size),
      removed: tn("savedSelections.loadedRemoved", reconciled.removed),
      unavailable: tn("savedSelections.loadedUnavailable", reconciled.unavailable),
    }), false, reconciled.selected);
  }

  function remove() {
    if (disabled || !active) return;
    if (!removeSavedSelection(active.name, sandbox)) {
      announce(t("savedSelections.error.storage"), true);
      return;
    }
    setSelections(readSavedSelections(sandbox));
    setChosen("");
    announce(t("savedSelections.removed"));
  }

  return (
    <details className="rounded-lg border bg-card px-4 py-3">
      <summary className="cursor-pointer text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring">
        {t("savedSelections.title")}
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">{t("savedSelections.help")}</p>
        {sandbox && <p className="text-xs text-muted-foreground">{t("localData.sandbox")}</p>}
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); save(); }}>
          <label htmlFor={inputId} className="flex min-w-44 flex-1 flex-col gap-1 text-xs text-muted-foreground">
            {t("savedSelections.name")}
            <input
              id={inputId}
              type="text"
              value={name}
              maxLength={MAX_SELECTION_NAME}
              disabled={disabled}
              onChange={(event) => setName(event.target.value)}
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:opacity-50"
            />
          </label>
          <Button variant="outline" type="submit" disabled={disabled || !selectionName(name)}>
            {t(replacing ? "savedSelections.update" : "savedSelections.save")}
          </Button>
        </form>
        {selections.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={t("savedSelections.choose")}
              value={chosen}
              onChange={(event) => { setChosen(event.target.value); setMessage(""); }}
              disabled={disabled}
              className="h-8 min-w-44 flex-1 rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:opacity-50"
            >
              <option value="">{t("savedSelections.choose")}</option>
              {selections.map((selection) => <option key={selection.name} value={selection.name}>{selection.name}</option>)}
            </select>
            <Button variant="outline" onClick={load} disabled={disabled || !active}>{t("savedSelections.load")}</Button>
            <Button variant="ghost" onClick={remove} disabled={disabled || !active}>{t("savedSelections.remove")}</Button>
          </div>
        ) : <p className="text-xs text-muted-foreground">{t("savedSelections.empty")}</p>}
        {message && messageFor.includes(selectionKey(selected)) && <p role={failed ? "alert" : "status"} className="text-xs text-muted-foreground">{message}</p>}
      </div>
    </details>
  );
}
