"use client";

import { useId } from "react";
import ReactMarkdown from "react-markdown";
import remarkFrontmatter from "remark-frontmatter";
import { PrismLight as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneDark } from "react-syntax-highlighter/dist/esm/styles/prism";
import typescript from "react-syntax-highlighter/dist/esm/languages/prism/typescript";
import bash from "react-syntax-highlighter/dist/esm/languages/prism/bash";
import json from "react-syntax-highlighter/dist/esm/languages/prism/json";
import sql from "react-syntax-highlighter/dist/esm/languages/prism/sql";
import { createModelMarkdownConfig, modelMarkdownIds } from "./model-markdown";
import { cn } from "@/lib/utils";

SyntaxHighlighter.registerLanguage("typescript", typescript);
SyntaxHighlighter.registerLanguage("ts", typescript);
SyntaxHighlighter.registerLanguage("bash", bash);
SyntaxHighlighter.registerLanguage("json", json);
SyntaxHighlighter.registerLanguage("sql", sql);

interface MarkdownReportProps {
  content: string;
}

const markdownConfig = createModelMarkdownConfig({
  remarkPlugins: [remarkFrontmatter],
  linkClassName: "text-primary underline underline-offset-2 hover:text-primary/80",
  components: {
    h1: ({ children }) => (
      <h1 className="text-2xl font-bold mt-6 mb-3 pb-2 border-b border-border">
        {children}
      </h1>
    ),
    h2: ({ children, id, className }) => (
      <h2
        id={id}
        className={cn("text-xl font-semibold mt-6 mb-2 pb-1 border-b border-border/50", className)}
      >
        {children}
      </h2>
    ),
    h3: ({ children }) => (
      <h3 className="text-lg font-semibold mt-4 mb-2">{children}</h3>
    ),
    h4: ({ children }) => (
      <h4 className="text-base font-semibold mt-3 mb-1">{children}</h4>
    ),
    p: ({ children }) => (
      <p className="text-sm leading-relaxed mb-3">{children}</p>
    ),
    ul: ({ children }) => (
      <ul className="list-disc pl-5 mb-3 text-sm space-y-1">{children}</ul>
    ),
    ol: ({ children, start }) => (
      <ol start={start} className="list-decimal pl-5 mb-3 text-sm space-y-1">
        {children}
      </ol>
    ),
    li: ({ children, id }) => <li id={id} className="leading-relaxed">{children}</li>,
    blockquote: ({ children }) => (
      <blockquote className="border-l-4 border-primary/30 pl-4 italic text-muted-foreground my-3">
        {children}
      </blockquote>
    ),
    hr: () => <hr className="border-border my-6" />,
    strong: ({ children }) => (
      <strong className="font-semibold">{children}</strong>
    ),
    table: ({ children }) => (
      <div className="overflow-x-auto my-4 rounded-md border border-border">
        <table className="w-full text-sm">{children}</table>
      </div>
    ),
    thead: ({ children }) => (
      <thead className="bg-muted/50 border-b border-border">{children}</thead>
    ),
    th: ({ children }) => (
      <th className="px-3 py-2 text-left text-xs font-semibold uppercase text-muted-foreground">
        {children}
      </th>
    ),
    td: ({ children }) => (
      <td className="px-3 py-2 border-t border-border/50">{children}</td>
    ),
    code({ className, children, ...props }) {
      const match = /language-(\w+)/.exec(className || "");
      const code = String(children).replace(/\n$/, "");
      if (match) {
        return (
          <SyntaxHighlighter
            style={oneDark}
            language={match[1]}
            customStyle={{
              margin: "1rem 0",
              borderRadius: "0.375rem",
              fontSize: "0.8rem",
              maxHeight: "32rem",
            }}
          >
            {code}
          </SyntaxHighlighter>
        );
      }
      return (
        <code
          className="rounded bg-muted px-1.5 py-0.5 text-xs font-mono text-foreground"
          {...props}
        >
          {children}
        </code>
      );
    },
  },
});

export function MarkdownReport({ content }: MarkdownReportProps) {
  const idPrefix = useId();
  return (
    <div className="max-w-none">
      <ReactMarkdown
        {...markdownConfig}
        {...modelMarkdownIds(idPrefix)}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
