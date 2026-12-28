/**
 * The messages at the top centre share one column, so that they push each other down instead of covering each other:
 * the tutorial hint, then the disaster banner, then the alerts.
 */
export const TOP_STACK_ID = "hud-top-stack";

/** The CSS `order` of each in the column, whichever was built first. */
export const TOP_STACK_ORDER = { tutorial: "1", disaster: "2", alerts: "3" } as const;

export function topStack(): HTMLElement {
  const found = document.getElementById(TOP_STACK_ID);
  if (found) return found;
  const el = document.createElement("div");
  el.id = TOP_STACK_ID;
  Object.assign(el.style, {
    position: "fixed",
    // Below the top bar.
    top: "50px",
    left: "0",
    right: "0",
    zIndex: "28",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: "6px",
    pointerEvents: "none",
  });
  document.body.appendChild(el);
  return el;
}
