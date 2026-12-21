import { describe, expect, test } from 'vitest';
import { isDismissTarget } from './dismissTargets';

const button = (className: string, label = '', text = '') => ({ tag: 'button', className, label, text });

describe('dismiss_popups targets', () => {
  test('never clicks X Follow and Following buttons', () => {
    const x = 'inline-flex transition-[color,fill,stroke,background-color,border-color,outline-color]';
    expect(isDismissTarget(button(x, 'Unfollow @LangChain', 'Following'))).toBe(false);
    expect(isDismissTarget(button(x, 'Follow @LangChain', 'Follow'))).toBe(false);
    expect(isDismissTarget(button('btn-ok', 'Unfollow @LangChain', 'Following'))).toBe(false);
  });

  test('never hides an entry of the page, such as a job or a suggested person', () => {
    expect(isDismissTarget(button('', 'Dismiss Rust Engineer job'))).toBe(false);
    expect(isDismissTarget(button('', 'Hide post by Ada'))).toBe(false);
    expect(isDismissTarget({ ...button('', 'Dismiss'), inEntry: true })).toBe(false);
    expect(isDismissTarget(button('', 'Dismiss'))).toBe(true);
    expect(isDismissTarget(button('', 'Dismiss Job search smarter with Premium'))).toBe(true);
  });

  test('ignores words that only contain a dismiss word', () => {
    for (const name of ['stroke-current', 'bookmark-btn', 'token-list', 'enclosed', 'unacceptable']) {
      expect(isDismissTarget(button(name))).toBe(false);
    }
  });

  test('still finds real dismiss buttons', () => {
    for (const name of ['modal-close', 'closeButton', 'popupClose', 'btn btn-ok', 'cookie_accept', 'dismiss', 'artdeco-modal__dismiss']) {
      expect(isDismissTarget(button(name))).toBe(true);
    }
    expect(isDismissTarget({ tag: 'div', className: '', label: 'Close', text: '' })).toBe(true);
    expect(isDismissTarget({ tag: 'span', className: 'icon-close', label: '', text: '' })).toBe(true);
    expect(isDismissTarget({ tag: 'a', className: 'accept-terms', label: '', text: '' })).toBe(false);
  });
});
