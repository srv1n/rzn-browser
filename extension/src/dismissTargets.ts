// Decides whether a button is safe for the dismiss_popups step to click.
// Class names are matched as whole words: a substring match on "ok" also hits
// "stroke" in Tailwind classes, which made the step click X's Follow buttons.

const DISMISS_WORD = /(^|[-_])(close|dismiss|accept|agree|ok|got-?it)([-_]|$)/i;
const CLOSE_WORD = /(^|[-_])close([-_]|$)/i;
const DISMISS_LABEL = /\b(close|dismiss)\b/i;

// Buttons that act on the user's account. Never a popup's dismiss button.
const ACCOUNT_ACTION =
  /^\s*(un)?(follow(ing)?|subscribed?|like|repost|retweet|bookmark|block|mute|connect)\b/i;

export interface DismissTarget {
  tag: string;
  className: string;
  label: string;
  text: string;
}

export function describeDismissTarget(el: Element): DismissTarget {
  return {
    tag: el.tagName.toLowerCase(),
    className: el.getAttribute('class') || '',
    label: el.getAttribute('aria-label') || '',
    text: (el.textContent || '').trim(),
  };
}

export function isAccountAction(target: DismissTarget): boolean {
  return ACCOUNT_ACTION.test(target.label) || ACCOUNT_ACTION.test(target.text);
}

export function isDismissTarget(target: DismissTarget): boolean {
  if (isAccountAction(target)) return false;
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
