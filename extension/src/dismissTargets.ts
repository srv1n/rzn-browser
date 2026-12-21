// Decides whether a button is safe for the dismiss_popups step to click.
// Class names are matched as whole words: a substring match on "ok" also hits
// "stroke" in Tailwind classes, which made the step click X's Follow buttons.

const DISMISS_WORD = /(^|[-_])(close|dismiss|accept|agree|ok|got-?it)([-_]|$)/i;
const CLOSE_WORD = /(^|[-_])close([-_]|$)/i;
const DISMISS_LABEL = /\b(close|dismiss)\b/i;

// Buttons that act on the user's account. Never a popup's dismiss button.
const ACCOUNT_ACTION =
  /^\s*(un)?(follow(ing)?|subscribed?|like|repost|retweet|bookmark|block|mute|connect)\b/i;

// "Dismiss Rust Engineer job" hides that job from the account's results: it acts on one entry of the
// page, not on a popup.
const HIDES_ENTRY = /\b(dismiss|close|hide|remove)\b.*\b(job|post|suggestion|recommendation|invitation|result|story|update)s?\s*$/i;
const ENTRY = 'li, article, tr, [role="listitem"], [role="article"], [role="row"], [role="option"]';
const POPUP = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

export interface DismissTarget {
  tag: string;
  className: string;
  label: string;
  text: string;
  /** Inside one entry of a list or feed, and in no dialog: its Dismiss button hides that entry. */
  inEntry?: boolean;
}

export function describeDismissTarget(el: Element): DismissTarget {
  return {
    tag: el.tagName.toLowerCase(),
    className: el.getAttribute('class') || '',
    label: el.getAttribute('aria-label') || '',
    text: (el.textContent || '').trim(),
    inEntry: !!el.closest(ENTRY) && !el.closest(POPUP),
  };
}

export function isAccountAction(target: DismissTarget): boolean {
  return ACCOUNT_ACTION.test(target.label) || ACCOUNT_ACTION.test(target.text);
}

export function isDismissTarget(target: DismissTarget): boolean {
  if (isAccountAction(target) || target.inEntry || HIDES_ENTRY.test(target.label)) return false;
  if (DISMISS_LABEL.test(target.label)) return true;
  const word = target.tag === 'button' ? DISMISS_WORD : CLOSE_WORD;
  if (!['button', 'a', 'span'].includes(target.tag)) return false;
  // Camel and snake case count as word breaks; utility classes with brackets,
  // colons or slashes are styling, not names.
  return target.className
    .split(/\s+/)
    .filter((name) => name && !/[[\]:/]/.test(name))
    .some((name) => word.test(name.replace(/([a-z0-9])([A-Z])/g, '$1-$2')));
}
