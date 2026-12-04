import { InfoIcon, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";

/// A first-launch card. The app draws it rather than sonner: sonner lays a
/// toast out on a single row, and two buttons beside a paragraph left the
/// text one letter wide, taller than the window. Here the text takes the
/// whole width and the buttons go underneath, one under the other when a
/// translation is too long for a single row.
function StartupCard({
  name,
  icon,
  title,
  body,
  secondary,
  primary,
}: {
  name: string;
  icon: ReactNode;
  title: string;
  body: string;
  secondary: { label: string; onClick: () => void };
  primary: { label: string; onClick: () => void };
}) {
  return (
    <div
      role="group"
      aria-labelledby={`${name}-title`}
      aria-describedby={`${name}-body`}
      className="flex w-full flex-col gap-3 rounded-lg border bg-popover p-4 text-popover-foreground shadow-lg"
    >
      <div className="flex gap-2.5">
        {icon}
        <div className="flex min-w-0 flex-col gap-1">
          <p id={`${name}-title`} className="text-sm font-medium">
            {title}
          </p>
          <p id={`${name}-body`} className="text-sm text-muted-foreground">
            {body}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" size="sm" className="grow" onClick={secondary.onClick}>
          {secondary.label}
        </Button>
        <Button size="sm" className="grow" onClick={primary.onClick}>
          {primary.label}
        </Button>
      </div>
    </div>
  );
}

/// The first-launch question about update checks: nothing is fetched before
/// a yes.
export function UpdateConsentToast({ onAnswer }: { onAnswer: (yes: boolean) => void }) {
  const { t } = useI18n();
  return (
    <StartupCard
      name="update-consent"
      icon={<InfoIcon aria-hidden className="mt-0.5 size-4 shrink-0" />}
      title={t("updates.ask.title")}
      body={t("updates.ask.body")}
      secondary={{ label: t("updates.ask.no"), onClick: () => onAnswer(false) }}
      primary={{ label: t("updates.ask.yes"), onClick: () => onAnswer(true) }}
    />
  );
}

/// The first-launch notice about anonymous usage statistics: on by default,
/// so the card says so before anything is sent, and offers the way out
/// first.
export function TelemetryNoticeToast({ onAnswer }: { onAnswer: (keep: boolean) => void }) {
  const { t } = useI18n();
  return (
    <StartupCard
      name="telemetry-notice"
      icon={<ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />}
      title={t("telemetry.notice.title")}
      body={t("telemetry.notice.body")}
      secondary={{ label: t("telemetry.notice.off"), onClick: () => onAnswer(false) }}
      primary={{ label: t("telemetry.notice.ok"), onClick: () => onAnswer(true) }}
    />
  );
}
