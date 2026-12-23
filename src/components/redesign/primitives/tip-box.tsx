import { cn } from "@/lib/utils";

export function TipBox({
  label = "TIP",
  children,
  className,
}: {
  label?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex items-start gap-3 rounded-[8px] border border-dashed border-amber-500/40 bg-amber-500/[0.04] px-4 py-3 dark:border-amber-500/30 dark:bg-amber-500/[0.06]",
        className
      )}
    >
      <span className="shrink-0 font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-amber-600 dark:text-amber-400">
        {label}
      </span>
      <span className="text-[11.5px] leading-relaxed text-ink-700 dark:text-ink-300">
        {children}
      </span>
    </div>
  );
}
