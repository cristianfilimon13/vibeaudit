# VibeAudit Dashboard Design

`BRAND-VOICE.md` defines how VibeAudit sounds. This file defines how the dashboard behaves and looks.

## Principles

### 1. Triage first

The dashboard answers: "What should I fix first?"

- Put urgent findings before charts and full reports.
- Rank findings by practical impact: severity, persistence and grade movement.
- Show the next action near each finding.
- Do not lead with the radar chart.

### 2. Grades are navigation

- Use the A–F grade pills on project cards, domain cards, run detail and compare views.
- Color grades with the brand scale, green to red. Do not use other colors for a grade.
- Make a domain grade a link when it leads to the domain detail.

### 3. Findings need context

A finding reads like a useful code review comment, not a scanner warning.

- Show severity, title, file path, line, explanation, code snippet and suggested fix when they exist.
- Keep collapsed rows compact. Expand into "What's wrong" and "Suggested fix".
- Do not put the full markdown report before the finding list.

### 4. Long runs need a live state

- Show progress per domain, with the grade of each finished domain.
- Show a live findings stream, or a "findings will appear here" empty state.
- Do not show only a spinner.

### 5. Compare explains change

- Show the previous grade, the current grade, the score delta, new findings and resolved findings.
- Use green for resolved or improved, red for regressions and new critical findings.
- Resolved and new counts never sit below the fold.
- Do not reduce compare to two radar charts.

## Visual language

- **Tokens:** `src/lib/redesign/tokens.ts` and `src/app/globals.css` (`--ink-*`, `--amber-*`, `--grade-*`, `--severity-*`). Use a token, not a hex value.
- **Fonts:** Geist and Geist Mono (`--font-sans`, `--font-mono`, set in `src/app/layout.tsx`). `tracking-tight-2` (-0.02em) for page and section titles.
- **Chrome:** a 56 px rail and a 240 px `SidebarPanel` that opens and closes in 240 ms (`src/components/redesign/chrome/`).
- **Cards are flat:** border and `bg-card`, no shadow. The elevation tokens (`--e-hero-card`, `--e-toggle-thumb`) are for floating elements only: tooltips, toggle thumbs, fixed action bars. `tests/unit/no-card-frame-shadow.test.ts` guards the card primitives.

## Primitives

Shared components live in `src/components/redesign/primitives/` and are exported from `src/components/redesign/index.ts`. Reuse them instead of writing a local version.

| Primitive | Purpose |
|-----------|---------|
| `GradePill` | A–F grade (sm, md, lg, xl) |
| `SeverityPill` | Severity badge |
| `BigSeverityBar` | Severity distribution bar |
| `SpiderChart` | Domain radar, with a dashed overlay for compare |
| `ScoreTrend` | Score history chart |
| `Section` | Section frame with `hint` and `action` slots |
| `FindingRow` | Collapsed and expanded finding |
| `RunCard` | Run summary tile |
| `BreadcrumbCrumb` | Breadcrumb item |
| `TipBox` | Tip container |
| `Toggle` | On/off switch |
