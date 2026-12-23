import { cn } from "@/lib/utils";

export function CodeDiffBlock({
  code,
  tone,
  title,
}: {
  code?: string | null;
  tone: "bad" | "good";
  title: string;
}) {
  // Hide the whole block (label + frame) when there's no real snippet — an empty
  // "Current code" / "Suggested fix" zone is noise, not signal.
  if (!code?.trim()) return null;

  return (
    <div className="space-y-1.5">
      <div className="font-mono text-[9.5px] uppercase tracking-[0.08em] text-muted-foreground">
        {title}
      </div>
      <div className="overflow-hidden rounded-[8px] border">
        <div
          className={cn(
            "border-l-[3px] px-3 py-2.5",
            tone === "bad"
              ? "border-l-severity-critical bg-severity-critical/10"
              : "border-l-grade-a bg-grade-a/10"
          )}
        >
          <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-7 text-ink-900 dark:text-ink-200">
            <code>
              {tone === "bad" ? "- " : "+ "}
              {code}
            </code>
          </pre>
        </div>
      </div>
    </div>
  );
}
