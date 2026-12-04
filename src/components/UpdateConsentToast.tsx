import { InfoIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";

/// The first-launch question about update checks. The app draws it rather
/// than sonner: sonner lays a toast out on a single row, and two buttons
/// beside a paragraph left the text one letter wide, taller than the window.
/// Here the text takes the whole width and the buttons go underneath, one
/// under the other when a translation is too long for a single row.
export function UpdateConsentToast({ onAnswer }: { onAnswer: (yes: boolean) => void }) {
  const { t } = useI18n();
  return (
    <div
      role="group"
      aria-labelledby="update-consent-title"
      aria-describedby="update-consent-body"
      className="flex w-full flex-col gap-3 rounded-lg border bg-popover p-4 text-popover-foreground shadow-lg"
    >
      <div className="flex gap-2.5">
        <InfoIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <div className="flex min-w-0 flex-col gap-1">
          <p id="update-consent-title" className="text-sm font-medium">
            {t("updates.ask.title")}
          </p>
          <p id="update-consent-body" className="text-sm text-muted-foreground">
            {t("updates.ask.body")}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" size="sm" className="grow" onClick={() => onAnswer(false)}>
          {t("updates.ask.no")}
        </Button>
        <Button size="sm" className="grow" onClick={() => onAnswer(true)}>
          {t("updates.ask.yes")}
        </Button>
      </div>
    </div>
  );
}
