// AGPL-3.0 §13 source offer. Rendered by every signed-in layout; the caller
// passes the URL from getSourceCodeUrl() (src/lib/source-url.ts).
export function SourceLink({ href }: { href: string }) {
  return (
    <footer className="shrink-0 px-4 py-2 text-xs text-muted-foreground md:px-6">
      VibeAudit is free software under the AGPL-3.0 ·{" "}
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="rounded-[3px] underline underline-offset-2 outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        Source
      </a>
    </footer>
  );
}
