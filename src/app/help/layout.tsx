import { SourceLink } from "@/components/redesign/chrome/source-link";
import { getSourceCodeUrl } from "@/lib/source-url";

export default function HelpLayout({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="dark"
      style={{
        background: "var(--ink-1000)",
        color: "var(--ink-100)",
        minHeight: "100vh",
      }}
    >
      {children}
      <SourceLink href={getSourceCodeUrl()} />
    </div>
  );
}
