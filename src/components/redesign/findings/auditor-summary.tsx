import { useId } from "react";
import ReactMarkdown from "react-markdown";
import { createModelMarkdownConfig, modelMarkdownIds } from "@/components/reports/model-markdown";
import { remarkDropTables, summaryHasProse } from "@/lib/audit/summary-prose";
import { cn } from "@/lib/utils";

interface AuditorSummaryProps {
  summary: string | null | undefined;
  className?: string;
}

const markdownConfig = createModelMarkdownConfig({
  remarkPlugins: [remarkDropTables],
});

// Styles go on the wrapper, not in `components` overrides: an override would
// have to forward every attribute react-markdown sets (`start` on a list,
// footnote ids and back-links), and dropping one breaks the markdown.
const markdownStyles = cn(
  "space-y-2 text-sm leading-6 text-foreground/85",
  "[&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:pl-5",
  "[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
  "[&_code]:rounded-[4px] [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px]",
  "[&_pre]:overflow-x-auto [&_pre]:rounded-[6px] [&_pre]:bg-muted [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
  "[&_a]:underline [&_a]:underline-offset-2",
  // A table nested in a blockquote, a list or a footnote stays (see summary-prose.ts).
  "[&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:text-[12px]",
  "[&_th]:border-b [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold [&_td]:px-2 [&_td]:py-1",
);

/** The summary of one domain, rendered as markdown without the auditor's count table. */
export function AuditorSummary({ summary, className }: AuditorSummaryProps) {
  // The run findings page shows one summary per domain; a prefix per card
  // keeps footnote ids unique, so each back-link finds its own footnote.
  const idPrefix = useId();
  if (!summary || !summaryHasProse(summary)) return null;

  return (
    <div className={cn("rounded-[10px] border bg-muted/30 px-4 py-3", className)}>
      <div className="mb-1.5 font-mono text-[10px] font-semibold uppercase text-muted-foreground">
        Summary
      </div>
      <div className={markdownStyles}>
        <ReactMarkdown
          {...markdownConfig}
          {...modelMarkdownIds(idPrefix)}
        >
          {summary}
        </ReactMarkdown>
      </div>
    </div>
  );
}
