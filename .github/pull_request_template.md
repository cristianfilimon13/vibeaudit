## What changed and why

<!-- One or two sentences. Link the issue: "Fixes #123". -->

## How you tested it

<!-- The commands you ran and what they showed. For a UI change, add a screenshot. -->

## Checklist

- [ ] The change does one thing, with no unrelated refactors.
- [ ] `npm run lint` and `npm run check` pass.
- [ ] The tests cover the changed behavior. A bug fix has a test that fails without the fix.
- [ ] The test tiers I touched pass (`npm run test:unit`, `test:components`, `test:integration`, `test:db`).
- [ ] A new migration passes `npm run test:migrate-check`.
- [ ] API routes: auth, Zod validation, a query scoped to the user, `deletedAt: null` on reads, `take` on every `findMany`.
- [ ] No `console.log`, `@ts-ignore`, `@ts-expect-error`, `eslint-disable`, or a `catch` that hides an error.
- [ ] UI: works with the keyboard, shows the focus, labels its controls, copy follows `docs/00_reference/BRAND-VOICE.md`.
- [ ] The docs change with the behavior, the setup, the API or a business rule.
- [ ] I agree that this contribution is licensed under AGPL-3.0-only.
