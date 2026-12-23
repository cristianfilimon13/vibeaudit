/**
 * The behaviour for a JS scroll (`scrollIntoView`, `scrollTo`). The global
 * `prefers-reduced-motion` rule in `globals.css` cannot override a behaviour
 * that JS passes explicitly, so each caller asks here.
 */
export function scrollBehavior(): ScrollBehavior {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "smooth";
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}
