import { codeFenceBalanceRule } from "./format/code-fence-balance";
import { normalizePlaceholderPathsRule } from "./format/normalize-placeholder-paths";
import { removeInlineScoreConflictsRule } from "./format/remove-inline-score-conflicts";
import { stripPreambleRule } from "./format/strip-preamble";
import { validateFrontmatterRule } from "./format/validate-frontmatter";
import { crossDomainFingerprintRule } from "./dedupe/cross-domain-fingerprint";
import { absenceClaimDetectRule } from "./evidence/absence-claim-detect";
import { ciExistsRule } from "./evidence/ci-exists";
import { lineContainsSignalRule } from "./evidence/line-contains-signal";
import { lineExistsRule } from "./evidence/line-exists";
import { pathExistsRule } from "./evidence/path-exists";
import { repoRootFileExistsRule } from "./evidence/repo-root-file-exists";
import { reviewerEvidenceBackfillRule } from "./evidence/reviewer-evidence-backfill";
import { reviewFindingsRule } from "./reviewer/review-findings";
import { noVisibleFindingsFloorRule } from "./scoring/no-visible-findings-floor";
import { recalculateDomainRule } from "./scoring/recalculate-domain";
import { recalculateOverallRule } from "./scoring/recalculate-overall";
import { hideContradictedRule } from "./visibility/hide-contradicted";
import { hideWeakEvidenceRule } from "./visibility/hide-weak-evidence";
import { keepRedactedRule } from "./visibility/keep-redacted";
import { keepVerifiedRule } from "./visibility/keep-verified";
import type { QualityRule, RulePhase } from "./types";

export const RULES_VERSION = "v1.0.0";

export const RULE_PHASE_ORDER: RulePhase[] = [
  "format",
  "evidence",
  "reviewer",
  "dedupe",
  "visibility",
  "scoring",
];

export const ALL_RULES: QualityRule[] = [
  stripPreambleRule,
  validateFrontmatterRule,
  codeFenceBalanceRule,
  removeInlineScoreConflictsRule,
  normalizePlaceholderPathsRule,
  absenceClaimDetectRule,
  pathExistsRule,
  lineExistsRule,
  lineContainsSignalRule,
  repoRootFileExistsRule,
  ciExistsRule,
  reviewerEvidenceBackfillRule,
  reviewFindingsRule,
  crossDomainFingerprintRule,
  hideContradictedRule,
  hideWeakEvidenceRule,
  keepRedactedRule,
  keepVerifiedRule,
  recalculateDomainRule,
  noVisibleFindingsFloorRule,
  recalculateOverallRule,
];
