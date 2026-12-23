import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Quality review",
  description:
    "How VibeAudit refines audit findings before they show up in reports and score trends.",
};

const sections = [
  {
    title: "What is quality review?",
    body: [
      "Quality review runs after an audit finishes. It cleans formatting, redacts secrets, checks whether the cited files and lines make sense, and sends weaker evidence through a second reviewer pass.",
      "The goal is simple: the report you read should feel like a careful code review, not raw model output.",
    ],
  },
  {
    title: "Why it exists",
    body: [
      "LLM audits can still ship awkward preambles, clear-text credentials, or claims that do not hold up against the repo. VibeAudit hides a finding when its rules find weak evidence and the reviewer does not verify it, or when the reviewer quotes the code that contradicts it.",
      "That keeps your dashboard, exported reports, and score trends coherent and safe to pass around.",
    ],
  },
  {
    title: "Examples",
    body: [
      "A finding that points to a file path that does not exist gets filtered.",
      "A finding that includes a real secret still appears, but the secret value is redacted before it reaches a report.",
      "A duplicate root cause across domains stays available internally, while the user-facing report shows the strongest version once.",
      "A missing-file claim such as \"No README at project root\" can stay visible when the absence itself is the evidence.",
    ],
  },
  {
    title: "Raw findings stay",
    body: [
      "Quality review never rewrites a finding's text: its description, suggestion and code snippet stay exactly as the auditor wrote them.",
      "The one exception is a detected secret: VibeAudit redacts it before it stores the finding.",
    ],
  },
];

export default function QualityReviewHelpPage() {
  return (
    <main
      style={{
        maxWidth: 900,
        margin: "0 auto",
        padding: "48px 32px 96px",
        position: "relative",
        zIndex: 1,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          marginBottom: 32,
        }}
      >
        <div>
          <p
            style={{
              fontFamily: "var(--f-mono)",
              fontSize: 11,
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              color: "var(--ink-500)",
              marginBottom: 10,
            }}
          >
            Help
          </p>
          <h1
            style={{
              fontSize: "clamp(2.2rem, 4vw, 3.8rem)",
              lineHeight: 1,
              letterSpacing: "-0.05em",
              color: "var(--ink-50)",
            }}
          >
            Quality review keeps the report honest.
          </h1>
        </div>
        <Link
          href="/dashboard"
          style={{
            color: "var(--amber-300)",
            fontFamily: "var(--f-mono)",
            fontSize: 12,
            textDecoration: "underline",
            textUnderlineOffset: 6,
          }}
        >
          Back to dashboard
        </Link>
      </div>

      <p
        style={{
          maxWidth: 680,
          color: "var(--ink-300)",
          fontSize: 18,
          lineHeight: 1.6,
          marginBottom: 36,
        }}
      >
        VibeAudit shows refined results by default. That means the report has
        already passed through a quality gate built to remove noise, protect
        secrets, and keep only findings the evidence supports.
      </p>

      <div style={{ display: "grid", gap: 16 }}>
        {sections.map((section) => (
          <section
            key={section.title}
            style={{
              border: "1px solid var(--ink-800)",
              borderRadius: 14,
              background: "rgba(23,21,19,0.92)",
              padding: 24,
            }}
          >
            <h2
              style={{
                fontSize: 24,
                letterSpacing: "-0.03em",
                color: "var(--ink-100)",
                marginBottom: 12,
              }}
            >
              {section.title}
            </h2>
            <div style={{ display: "grid", gap: 10 }}>
              {section.body.map((paragraph) => (
                <p
                  key={paragraph}
                  style={{
                    color: "var(--ink-300)",
                    fontSize: 16,
                    lineHeight: 1.65,
                  }}
                >
                  {paragraph}
                </p>
              ))}
            </div>
          </section>
        ))}
      </div>
    </main>
  );
}
