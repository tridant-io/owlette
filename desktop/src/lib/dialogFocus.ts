/**
 * `onOpenAutoFocus` for a dialog whose first control is a button, a switch, a select
 * or a nav row rather than a text field. radix focuses that control on open, and the
 * webview counts the move as keyboard focus whether the dialog came from a click, the
 * tray or the service, so it opened wearing its focus ring. the dialog takes focus
 * itself instead (its content carries `outline-none`): nothing shows, an enter presses
 * nothing, and tab still starts at that first control. a dialog that opens on a text
 * field keeps radix's default.
 */
export function focusDialogItself(event: Event) {
  event.preventDefault()
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true })
}
