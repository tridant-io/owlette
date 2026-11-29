/**
 * The control a Tab press lands on first inside `root`, in document order. jsdom
 * does not move focus on Tab, so a test reads the order instead of pressing it.
 */
export function firstTabStop(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>(
    'button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), [tabindex="0"]',
  )
}
