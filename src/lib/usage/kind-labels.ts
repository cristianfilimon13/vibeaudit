export function kindLabel(kind: string): string {
  switch (kind) {
    case "AUDIT":
      return "Audits";
    case "PROMPT_GENERATION":
      return "Prompt generation";
    case "PROMPT_ADAPTATION":
      return "Prompt adaptation";
    case "REFINEMENT_REVIEWER":
      return "Refinement reviewer";
    case "RECONCILE_MATCH":
      return "Reconcile match";
    case "DOMAIN_MATCH":
      return "Domain finding match";
    case "RECONCILE_RESCAN":
      return "Reconcile rescan";
    case "PHASE_DETECT":
      return "Phase detect";
    case "OTHER":
      return "Other";
    default:
      return kind;
  }
}
