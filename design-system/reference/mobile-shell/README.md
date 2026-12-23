# mobile-shell

The frozen reference for the phone shell: `MobileNav` (`src/components/layout/mobile-nav.tsx`), the header bar and its tray. It renders below `md` only; the desktop shell (Rail + sidebar) does not change.

| Field | Value |
|---|---|
| Archetype | shell |
| Source | no mockup: 3 variants on a prototype surface, the owner picked one |
| Date | 2026-11-24 |
| Route | `/projects` at 390×844 (the shell is the same on every dashboard route below `md`) |
| Harness | `src/app/visual-harness/mobile-shell/page.tsx` |
| Fixture | `design-system/reference/mobile-shell/fixture.ts` |
| Spec | `tests/visual/mobile-shell.spec.ts` |
| Baseline | `tests/visual/__screenshots__/mobile-shell-chromium-darwin.png` (viewport 390×844, light theme) |

## Winning variant: Tray

Axis: **a disclosure panel anchored under the header.** The tray drops from under the 56 px bar, on the Rail's dark surface (`ink-*` tokens). The page stays in view, dimmed. The tray is not a dialog: there is no focus trap, and focus that leaves the header and the tray closes it. Escape closes it and puts focus back on the menu button. A tap on the dimmed page, a nav link and a route change close it too.

The tray holds the three Rail sections from `src/components/redesign/chrome/nav-items.ts` (Projects, Runs, Settings), the `ThemeToggle`, and the account row: avatar, email and `SignOutButton`. It has no context slots (Domains, Findings, Audit runs); the search on a phone is the one on the Projects page.

Picked by the owner on 2026-11-24, for the lightest accessibility model and the page context kept in view. The known cost: the least room of the three, a cramped account row, and no room past about five sections.

## Rejected directions

- **Drawer** (the desktop sidebar brought in from the left as a modal dialog): it covers about 76% of the screen, the left menu button is a long thumb reach, and it carries the heaviest accessibility burden (scrim, focus trap, its own close button).
- **Sheet** (a full-screen takeover with large type and a one-line description per section): it hides the page entirely, it is the heaviest surface for three sections, and the descriptions are more copy to maintain.

## What it photographs

The harness renders the production `MobileNav` with the fixture user, the tray open (`initialOpen`) and Projects as the current section (`pathname` override). It sits in the dashboard layout's column (`MobileNav`, then `<main>`, then the source footer), above a static Projects page built from the fixture. The page uses the real primitives (grade pill, effort badge, severity bar and pills, input, buttons). The project cards are a static copy of the Projects card's look, because the real card reads the active-runs context, which polls the API. No fetch, no session, no database.

`accepted.png` is a byte-for-byte copy of the baseline, taken when the owner's pick was promoted. It is never compared automatically.

## Masks

None.

Not a mask: the spec hides `nextjs-portal`, the Next.js dev indicator. It shows only on the dev server, never in a production build, and it is not part of the shell.

## Baseline history

- 2026-11-24 — created from the promoted Tray variant (owner's pick, 2026-11-24)
- 2026-11-28 — updated by the owner after `e3db185` (severity breakdown B): the project cards behind the tray show the square grade pill and the square effort badge. The tray is unchanged. `accepted.png` stays the 2026-11-24 pick.
