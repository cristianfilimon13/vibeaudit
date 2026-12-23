import type { Metadata } from "next";

/** Every document title ends with the product name (A11y M-03). */
export const TITLE_TEMPLATE = "%s · VibeAudit";

/**
 * The title of a layout. A layout has child segments, and Next hands them the
 * template of the layout's own title. A plain string title has no template, so
 * every route below it would lose the "· VibeAudit" suffix. This form names the
 * layout and passes the template on. A page has no child segments: a plain
 * string is fine there.
 */
export function layoutTitle(title: string): Metadata["title"] {
  return { default: title, template: TITLE_TEMPLATE };
}
