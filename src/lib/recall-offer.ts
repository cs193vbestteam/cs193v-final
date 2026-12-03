/**
 * The words that start what the assistant says it remembers from an earlier plan (recall.ts
 * `recallQuestion`), and how the chat finds that sentence in the stored opening message.
 *
 * On its own, with nothing imported, so the chat component can use it in the browser.
 */
export const RECALL_PREFIX = "From last time I have: ";

/**
 * What the opening message says is remembered and asks about, or null when it offers nothing.
 * The chat's greeting screen shows it: a person is asked whether it is still right, and it is
 * sent to the model, so they have to be able to read it before they answer.
 */
export function recallOffer(opening: string | undefined): string | null {
  const at = opening?.indexOf(RECALL_PREFIX) ?? -1;
  return at < 0 ? null : opening!.slice(at).trim();
}

/**
 * What the greeting screen's "Yes, still right" sends. One word the server reads as a yes with
 * no model needed (recall.ts `recalled`), so the tap records exactly what was offered.
 */
export const RECALL_YES = "Yes";
