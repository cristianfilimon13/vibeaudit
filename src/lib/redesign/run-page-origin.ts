// A run's domain page and its "All findings" page open from two places: the
// project page, which shows the project's latest run, and a run page. The way
// back differs. From the project page, the only way back is the project: the
// run is not a page the user passed through. From a run, the way back is the
// full project / run trail. The project page marks its links into the run
// with this query param, so the target page knows where the user came from.

const ORIGIN_PARAM = "from";
const PROJECT_ORIGIN = "project";

/** Marks a link from the project page into one of its runs' pages. */
export function withProjectOrigin(href: string): string {
  return `${href}?${ORIGIN_PARAM}=${PROJECT_ORIGIN}`;
}

/** True when the page was opened from the project page. */
export function isFromProject(
  searchParams: Pick<URLSearchParams, "get"> | null
): boolean {
  return searchParams?.get(ORIGIN_PARAM) === PROJECT_ORIGIN;
}
