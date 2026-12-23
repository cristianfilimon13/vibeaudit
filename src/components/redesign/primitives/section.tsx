import { cn } from "@/lib/utils";

export function Section({
  title,
  hint,
  action,
  children,
  className,
  contentClassName,
}: {
  title: string;
  hint?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  contentClassName?: string;
}) {
  return (
    <section
      className={cn(
        "rounded-[12px] border border-border bg-card",
        className
      )}
    >
      <div className="flex items-center justify-between gap-4 border-b border-border/60 px-[18px] py-[14px]">
        <div className="flex min-w-0 items-baseline gap-3">
          <h2 className="text-sm font-semibold tracking-tight-2">{title}</h2>
          {hint != null && (
            <span className="truncate font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
              {hint}
            </span>
          )}
        </div>
        {action != null && <div className="shrink-0">{action}</div>}
      </div>
      <div className={cn("p-4", contentClassName)}>{children}</div>
    </section>
  );
}
