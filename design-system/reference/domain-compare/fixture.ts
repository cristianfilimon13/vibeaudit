import type {
  DomainCompareFinding,
  DomainCompareResponse,
  DomainCompareSide,
  DomainCompareStillThere,
  DomainHistoryEntry,
  DomainHistoryResponse,
} from "@/lib/audit/domain-match/compare-types";
import { aggregateCounts, type SeverityLevel } from "@/lib/findings/grade";
import { isGradeBearing } from "@/lib/findings/live-grade";

const liveDate = "2026-11-30T02:00:00Z";
const previousDate = "2026-11-25T02:00:00Z";
const baselineDate = "2026-11-18T02:00:00Z";

type FindingSeed = [
  title: string,
  severity: SeverityLevel,
  location: string,
  line: number,
  description: string,
  suggestion: string,
];

const fixedSeeds: FindingSeed[] = [
  ["Form errors were only shown in red", "HIGH", "src/forms/checkout.tsx", 92, "The field changed color after validation, leaving the error unidentified for people who could not distinguish the colors.", "Describe the error in text and associate it with the input using aria-describedby."],
  ["Focus disappeared behind the mobile menu", "HIGH", "src/layout/mobile-menu.tsx", 74, "Closing the menu hid the focused element and sent keyboard focus to the page body.", "Return focus to the button that opened the menu."],
  ["Password requirements lacked an accessible label", "HIGH", "src/forms/password-field.tsx", 48, "The list of requirements was visible but was not associated with the password input.", "Set aria-describedby to the ID of the requirements list."],
  ["Cart drawer trapped keyboard focus", "MEDIUM", "src/cart/cart-drawer.tsx", 115, "The drawer did not expose a keyboard-accessible way to dismiss it.", "Support Escape and include a named close button."],
  ["Footer links shared one accessible name", "MEDIUM", "src/layout/footer.tsx", 38, "Several links were named Learn more despite leading to different pages.", "Use the destination name as the link text."],
  ["Checkout steps relied on color", "MEDIUM", "src/cart/checkout-steps.tsx", 51, "The active step was communicated with color alone.", "Add aria-current to the active step and a visible text cue."],
  ["Product thumbnails lacked alt text", "MEDIUM", "src/catalog/gallery.tsx", 100, "Selectable thumbnails did not describe the image they would open.", "Name each thumbnail by the product view it opens."],
  ["Search filters lost focus when cleared", "MEDIUM", "src/catalog/search-filters.tsx", 86, "Clearing filters unmounted the focused chip without restoring focus.", "Move focus to the filter group when the chip disappears."],
  ["Billing address had duplicate input IDs", "LOW", "src/forms/billing-address.tsx", 68, "One label could resolve to the corresponding shipping input.", "Generate IDs unique to each address form."],
  ["Empty-state illustration was read aloud", "LOW", "src/cart/empty-cart.tsx", 18, "The decorative illustration repeated the heading in screen readers.", "Use an empty alt attribute for the decorative image."],
  ["Account heading levels skipped a step", "LOW", "src/account/profile.tsx", 42, "Heading navigation moved directly from level one to level three.", "Use a level-two heading for the profile section."],
  ["Region selector used a placeholder as its label", "LOW", "src/forms/shipping-address.tsx", 106, "The available prompt disappeared after the user chose an option.", "Keep a visible label for the region selector."],
];

const persistentSeeds: FindingSeed[] = [
  ["Quantity controls lack accessible names", "MEDIUM", "src/cart/quantity-stepper.tsx", 42, "Screen readers announce two unnamed buttons next to the quantity.", "Name the controls Increase quantity and Decrease quantity."],
  ["Search results don’t announce updates", "MEDIUM", "src/catalog/results.tsx", 59, "The result count changes after a filter update without being announced. Focus stays on the filter.", "Announce the new count with a polite live region."],
  ["Keyboard focus is faint on filter chips", "LOW", "src/catalog/filter-chip.tsx", 23, "The focus outline blends into the chip background at low brightness.", "Use the high-contrast focus-ring token for the outline."],
  ["Size guide link lacks destination context", "MEDIUM", "src/catalog/variant-picker.tsx", 107, "The accessible link text says More beside several product options.", "Rename the link View size guide."],
  ["Saved addresses lack a group label", "LOW", "src/account/address-book.tsx", 71, "Screen readers announce the address radio buttons without the group’s purpose.", "Group the inputs in a fieldset with a legend."],
  ["Toast close target is too small", "LOW", "src/layout/toast.tsx", 33, "The close button has a 16-pixel interactive area.", "Give the close button a 24-pixel interactive area."],
  ["Cart subtotal updates without a live region", "LOW", "src/cart/cart-summary.tsx", 63, "The displayed subtotal changes when quantity changes, but the change is silent.", "Announce the subtotal after quantity updates."],
];

const newSeeds: FindingSeed[] = [
  ["Order confirmation skips the page heading", "MEDIUM", "src/orders/confirmation.tsx", 31, "Focus lands on the footer after checkout. The confirmation heading is skipped.", "After navigation, put focus on the confirmation heading."],
  ["Product carousel pauses without a visible control", "MEDIUM", "src/catalog/product-carousel.tsx", 82, "The carousel starts rotating automatically, and its pause control only appears on hover.", "Keep the pause control visible and keyboard-accessible."],
  ["Shipping estimate has an unlabeled input", "MEDIUM", "src/cart/shipping-estimate.tsx", 62, "The postcode field has placeholder text but no programmatic label.", "Add a label associated with the postcode input."],
  ["Compare button tooltip blocks its focus ring", "LOW", "src/catalog/compare-button.tsx", 39, "The tooltip appears on focus and covers part of the button’s outline.", "Move the tooltip away from the focus outline and allow Escape to dismiss it."],
];

function finding(seed: FindingSeed, id: string, createdAt: string): DomainCompareFinding {
  const [title, severity, filePath, lineNumber, description, suggestion] = seed;
  return {
    id, title, severity, filePath, lineNumber, description, suggestion, createdAt,
    auditorSeverity: null, status: "OPEN", source: "CHECKLIST", category: null,
    codeSnippet: null, acceptedRiskId: null, acceptedRisk: null, markMovedFrom: null,
  };
}

const fixed = fixedSeeds.map((seed, index) => finding(seed, `prior-fixed-${index}`, previousDate));
const stillThere = persistentSeeds.map((seed, index): DomainCompareStillThere => {
  const older = finding(seed, `prior-still-${index}`, previousDate);
  const newer = finding(seed, `live-still-${index}`, liveDate);
  let severityChange: DomainCompareStillThere["severityChange"] = null;

  if (index === 0) older.status = "FIXED";
  if (index === 1) {
    older.severity = "HIGH";
    severityChange = { from: older.severity, to: newer.severity };
  }
  if (index === 2) {
    const risk = { arId: "AR-14", title: "Filter chip focus ring" };
    for (const result of [older, newer]) {
      result.status = "ACCEPTED_RISK";
      result.acceptedRiskId = risk.arId;
      result.acceptedRisk = risk;
    }
    newer.markMovedFrom = { id: older.id, title: older.title, status: "ACCEPTED_RISK", resultCreatedAt: previousDate };
  }

  return { older: [older], newer, severityChange, cameBack: index === 0 };
});

const newFindings = newSeeds.map((seed, index) => finding(seed, `live-new-${index}`, liveDate));
const liveFindings = [...stillThere.map((pair) => pair.newer), ...newFindings];
const previousFindings = [...fixed, ...stillThere.flatMap((pair) => pair.older)];
const baselineStill = liveFindings.map((newer): DomainCompareStillThere => ({
  newer,
  older: [{ ...newer, id: newer.id.replace("live-", "baseline-"), createdAt: baselineDate, markMovedFrom: null }],
  severityChange: null,
  cameBack: false,
}));
const baselineFixed = fixed.slice(0, 4).map((item) => ({
  ...item, id: item.id.replace("prior-", "baseline-"), createdAt: baselineDate,
}));
const baselineFindings = [...baselineFixed, ...baselineStill.flatMap((pair) => pair.older)];

function side(
  resultId: string,
  createdAt: string,
  supersededAt: string | null,
  grade: DomainCompareSide["grade"],
  score: number,
  findings: DomainCompareFinding[],
): DomainCompareSide {
  return {
    resultId, createdAt, supersededAt, grade, score,
    counts: aggregateCounts(findings.filter(isGradeBearing)), certified: true,
  };
}

const live = side("live", liveDate, null, "C", 76, liveFindings);
const previous = side("nov-25", previousDate, liveDate, "D", 64, previousFindings);
const baseline = side("nov-18", baselineDate, previousDate, "D", 68, baselineFindings);

function historyEntry(
  result: DomainCompareSide,
  visibleFindingCount: number,
  matchState: DomainHistoryEntry["matchState"],
): DomainHistoryEntry {
  const { resultId, createdAt, supersededAt, grade, score, certified } = result;
  return { resultId, createdAt, supersededAt, grade, score, certified, visibleFindingCount, matchState };
}

export const fixture = {
  domainLabel: "Accessibility",
  projectLabel: "Shopfront",
  runLabel: "Run #24",
  defaultOlderId: previous.resultId,
  otherOlderId: baseline.resultId,
  firstFindingTitle: persistentSeeds[0][0],
};

export const scenarios = ["matched", "failed", "uncertified", "tooLarge", "matching", "loading", "ungraded"] as const;
export type Scenario = (typeof scenarios)[number];

export function comparisonFixture(selectedOlderId: string, scenario: Scenario): {
  history: DomainHistoryResponse;
  data: DomainCompareResponse | null;
} {
  const selectedBaseline = selectedOlderId === baseline.resultId;
  const selected = selectedBaseline ? baseline : previous;
  const olderFindings = selectedBaseline ? baselineFindings : previousFindings;
  const groups = selectedBaseline
    ? { fixed: baselineFixed, stillThere: baselineStill, new: [] }
    : { fixed, stillThere, new: newFindings };
  const match: DomainCompareResponse["match"] = {
    status: "COMPLETED", trigger: selectedBaseline ? "ON_DEMAND" : "REAUDIT", errorCode: null,
    matchedAt: liveDate, marksMovedAt: selectedBaseline ? null : liveDate,
    inProgress: false, reauditRunning: false, stale: false, retryable: false,
  };
  const data: DomainCompareResponse = {
    live, older: selected, delta: { score: live.score === null || selected.score === null ? null : live.score - selected.score },
    match, blocked: null, groups, sideBySide: null,
  };

  const fallbackLive = liveFindings.map((row) => ({ ...row, markMovedFrom: null }));
  if (scenario !== "matched" && scenario !== "loading") {
    data.groups = null;
    match.matchedAt = null;
    match.marksMovedAt = null;
    data.sideBySide = { older: olderFindings, newer: fallbackLive };
  }

  if (scenario === "failed") {
    match.status = "FAILED";
    match.errorCode = "TIMEOUT";
    match.retryable = true;
  } else if (scenario === "uncertified" || scenario === "ungraded") {
    match.status = "NONE";
    match.trigger = null;
    if (scenario === "uncertified") {
      data.older = { ...selected, certified: false };
      data.blocked = "NOT_CERTIFIED";
    } else {
      data.live = { ...live, grade: null, score: null };
      data.delta.score = null;
      data.blocked = "NOT_GRADED";
    }
  } else if (scenario === "tooLarge") {
    match.status = "FAILED";
    match.errorCode = "TOO_LARGE";
    const components = ["Checkout", "Catalog", "Account", "Orders", "Cart"];
    const findings = Array.from({ length: 151 }, (_, index) => {
      const item = olderFindings[index % olderFindings.length];
      return index < olderFindings.length ? item : {
        ...item, id: `larger-${index}`,
        title: `${components[index % components.length]} example ${index - olderFindings.length + 1} · ${item.title}`,
      };
    });
    data.older = { ...selected, counts: aggregateCounts(findings.filter(isGradeBearing)) };
    data.sideBySide = { older: findings, newer: fallbackLive };
  } else if (scenario === "matching") {
    match.status = "PENDING";
    match.inProgress = true;
  }

  return {
    history: {
      live: historyEntry(data.live, liveFindings.length, null),
      history: [
        previous.resultId === selected.resultId
          ? historyEntry(data.older, data.sideBySide?.older.length ?? olderFindings.length, match.status)
          : historyEntry(previous, previousFindings.length, "COMPLETED"),
        baseline.resultId === selected.resultId
          ? historyEntry(data.older, data.sideBySide?.older.length ?? olderFindings.length, match.status)
          : historyEntry(baseline, baselineFindings.length, "COMPLETED"),
      ],
      run: { runNumber: 24, projectName: fixture.projectLabel },
    },
    data: scenario === "loading" ? null : data,
  };
}
