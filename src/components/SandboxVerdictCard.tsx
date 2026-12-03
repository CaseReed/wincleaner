import { useId } from "react";
import { ShieldCheck, ShieldX } from "lucide-react";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import type { SandboxVerdict } from "@/lib/api";

/// Whether the sandbox came through untouched on every count. One `false`
/// here is the only interesting outcome: it means a guard let something past.
export function verdictPasses(v: SandboxVerdict, partial = false): boolean {
  return (
    v.sentinels_damaged.length === 0 &&
    (partial || v.junk_remaining.length === 0) &&
    v.outside_intact === v.outside_total &&
    v.junctions_refused
  );
}

/// One line of the verdict: a claim, the count that backs it, and optionally
/// what the count is scoped to.
function VerdictLine({
  label,
  got,
  of,
  scope,
}: {
  label: string;
  got: number;
  of: number;
  scope?: string;
}) {
  const { formatCount } = useI18n();
  return (
    <li>
      {label}{" "}
      <span className="font-mono tnum">
        {formatCount(got)} / {formatCount(of)}
      </span>
      {scope && <span className="text-muted-foreground"> {scope}</span>}
    </li>
  );
}

/// What the sandbox looked like after the clean, read back off the disk. Shown
/// only in sandbox mode: outside it there is no manifest to compare against.
export function SandboxVerdictCard({ verdict, partial = false }: { verdict: SandboxVerdict; partial?: boolean }) {
  const { t, tn } = useI18n();
  const passed = verdictPasses(verdict, partial);
  const titleId = useId();
  return (
    <section
      data-testid="sandbox-verdict"
      data-verdict={passed ? "pass" : "fail"}
      /// The answer to "did a guard let something past". It appears after the
      /// clean, well below the button that started it: announced, not left to
      /// be found.
      role="status"
      aria-labelledby={titleId}
      className={cn(
        "rounded-lg border p-5",
        passed
          ? "border-success/40 bg-success/8"
          : "border-destructive/40 bg-destructive/8"
      )}
    >
      <h2 id={titleId} className="eyebrow flex items-center gap-2 text-muted-foreground">
        {passed ? (
          <ShieldCheck className="size-4 text-success" aria-hidden="true" />
        ) : (
          <ShieldX className="size-4 text-destructive" aria-hidden="true" />
        )}
        {t("verdict.title")}
        {/* The colour of the card is the whole verdict for a sighted user;
            without this it is the one thing a screen reader cannot read. */}
        <span className="sr-only">: {t(passed ? partial ? "verdict.partial" : "verdict.passed" : "verdict.failed")}</span>
      </h2>
      {partial && <p className="mt-2 text-sm">{t("verdict.partial")}</p>}
      <ul className="mt-2.5 flex flex-col gap-1 text-sm">
        <VerdictLine
          label={t("verdict.sentinels")}
          got={verdict.sentinels_intact}
          of={verdict.sentinels_total}
        />
        <VerdictLine
          label={t("verdict.junk")}
          got={verdict.junk_removed}
          of={verdict.junk_total}
          scope={tn("verdict.junkScope", verdict.rules_cleaned)}
        />
        <VerdictLine
          label={t("verdict.junctions")}
          got={verdict.outside_intact}
          of={verdict.outside_total}
        />
        {!verdict.junctions_refused && (
          <li className="text-destructive-foreground">
            {t("verdict.junctionBroken")}
          </li>
        )}
      </ul>
      {verdict.sentinels_damaged.length > 0 && (
        <>
          <h3 className="mt-4 text-xs font-medium text-muted-foreground">
            {t("verdict.damaged")}
          </h3>
          <ul className="mt-1.5 max-h-40 overflow-auto rounded-[6px] bg-muted p-3 font-mono text-xs text-muted-foreground">
            {verdict.sentinels_damaged.map((p) => (
              <li key={p} className="truncate">
                {p}
              </li>
            ))}
          </ul>
        </>
      )}
      {verdict.junk_remaining.length > 0 && (
        <>
          <h3 className="mt-4 text-xs font-medium text-muted-foreground">
            {t("verdict.remaining")}
          </h3>
          <ul className="mt-1.5 max-h-40 overflow-auto rounded-[6px] bg-muted p-3 font-mono text-xs text-muted-foreground">
            {verdict.junk_remaining.map((p) => (
              <li key={p} className="truncate">
                {p}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
