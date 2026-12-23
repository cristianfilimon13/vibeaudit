# domain-compare

| Field | Value |
|---|---|
| Archetype | detaliu |
| Source | Three prototypes reviewed in the picker, with Timeline selected by the owner |
| Pick date | 2026-11-30 |
| Route | `/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/compare` |
| Harness | `/visual-harness/domain-compare` |
| Fixture | `design-system/reference/domain-compare/fixture.ts` |
| Spec | `tests/visual/domain-compare.spec.ts` |
| Baseline | `tests/visual/__screenshots__/domain-compare-chromium-darwin.png` (1440 × 900, light theme) |

## Picked direction

Timeline keeps the live result and older results in a sticky history rail on wide layouts. On narrow layouts, the rail sits above the comparison. The three outcome buttons switch the findings under the grade, score and visible finding totals. Each group starts with up to five rows, with the rest available through the list control. This makes repeated comparisons easy while keeping one outcome in view at a time.

## Other prototype directions

- **Ledger** put all groups in a vertical report with an older-result dropdown and links that jumped to each group.
- **Triage Board** placed outcomes in separate columns on wide screens, stacked them on narrow screens and opened finding details in a dialog.

## Component props

`DomainCompareView` in `src/components/redesign/domain-compare/domain-compare-view.tsx` takes the following props. The response types come from `src/lib/audit/domain-match/compare-types.ts`.

```ts
{
  history: DomainHistoryResponse;
  data: DomainCompareResponse | null;
  selectedOlderId: string;
  onSelectOlder: (resultId: string) => void;
  onRetry: () => void;
  retrying: boolean;
}
```

`data: null` shows the loading state. The page renders its breadcrumbs with `BreadcrumbCrumb`, followed by `DomainCompareHeading` with the domain label, and supplies the selected result and callbacks to `DomainCompareView`.

`MovedMarkOrigin({ origin }: { origin: MarkOrigin })` lives in `src/components/redesign/primitives/moved-mark-origin.tsx`. `MarkOrigin` comes from `src/lib/findings/mark-origin.ts`. `FindingRow` renders the primitive when `FindingRowData.markMovedFrom` is supplied.

## Frozen data

The default case is Accessibility. The live result from 30 Nov 2026 has 11 visible findings. Compared with 25 Nov 2026 and its 19 visible findings, 12 are Fixed, 7 are Still there and 4 are New. Still there includes a finding that came back, a High to Medium severity change, and an Accepted risk with its source date. The second historical result, from 18 Nov 2026, has no new findings when selected.

Add `?state=failed` for side-by-side lists and Retry matching, `?state=uncertified` for incomplete findings, `?state=ungraded` for a missing grade, `?state=tooLarge` for a result with 151 findings, `?state=matching` for matching progress, or `?state=loading` for the initial wait. The harness uses the app's root providers and frozen data. Its selection and retry callbacks navigate through the fixture states.

`accepted.png` is a byte-for-byte copy of the first baseline generated for the promoted Timeline.

## Masks

None. The spec hides `nextjs-portal` because it belongs to the Next.js development server.

## Baseline history

- 2026-11-30 — created from the promoted Timeline after the owner's pick.
