/** Focus the chat composer textarea, if it is mounted. */
export function focusComposer(): void {
  document.querySelector<HTMLTextAreaElement>('.input-bar textarea')?.focus()
}
