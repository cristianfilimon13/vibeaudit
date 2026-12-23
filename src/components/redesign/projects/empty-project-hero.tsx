"use client";

import Link from "next/link";
import { Loader2, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DecorativeBars } from "@/components/redesign/projects/decorative-bars";
import { TipBox } from "@/components/redesign";

const STEPS: Array<[string, string, string]> = [
  ["1", "Scan", "16 domains analysed"],
  ["2", "Score", "Grade A++ to E per domain + overall"],
  ["3", "Triage", "Findings with severity, location and a suggested fix"],
];

export function EmptyProjectHero({
  projectName,
  projectSlug,
  onRun,
  running,
  canConfigurePrompts,
}: {
  projectName: string;
  projectSlug?: string;
  onRun: () => void;
  running?: boolean;
  canConfigurePrompts: boolean;
}) {
  return (
    <section className="mx-auto flex max-w-[760px] flex-col items-center rounded-[16px] border bg-card px-12 py-10 text-center">
      <DecorativeBars />
      <h2 className="mt-4 text-3xl font-semibold tracking-tight">
        Ready to audit {projectName}
      </h2>
      <p className="mt-3 max-w-xl text-sm leading-6 text-muted-foreground">
        VibeAudit audits the repo in 16 domains: security, performance,
        accessibility, architecture and more. The first run is your baseline.
        Its duration depends on the repo size and the engine.
      </p>
      <div className="mt-6 grid w-full gap-3 text-left md:grid-cols-3">
        {STEPS.map(([n, title, body]) => (
          <div
            key={n}
            className="flex flex-col gap-1.5 rounded-[10px] border bg-ink-50/60 p-[14px] dark:bg-ink-1000/40"
          >
            <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-amber-600 dark:text-amber-400">
              STEP {n}
            </span>
            <span className="text-[13px] font-semibold text-ink-1000 dark:text-ink-50">
              {title}
            </span>
            <span className="text-[11.5px] leading-relaxed text-ink-600 dark:text-ink-400">
              {body}
            </span>
          </div>
        ))}
      </div>
      <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
        <Button onClick={onRun} disabled={running}>
          {running ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Play className="mr-2 h-4 w-4" />
          )}
          Run first audit
        </Button>
        {canConfigurePrompts &&
          (projectSlug ? (
            <Button variant="outline" asChild>
              <Link href={`/projects/${projectSlug}/prompts`}>Configure prompts first</Link>
            </Button>
          ) : (
            <Button variant="outline" disabled>Configure prompts first</Button>
          ))}
      </div>
      {canConfigurePrompts && (
        <TipBox className="mt-5 w-full max-w-md">
          edit the prompt of any domain in Configure prompts
        </TipBox>
      )}
    </section>
  );
}
