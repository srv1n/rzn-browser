// A site that changes the address without loading a page may still show the old page's text then. The
// switch asks here whether the text of the new address has come.

/**
 * Runs in the page (isolated world). The first call starts watching the text; it only looks. Each call
 * answers: did the address change in this document (`moved`), does the text differ from what was there
 * before that (`changed`), and a mark of the text now, to see that it stopped changing.
 * `event`: why it is asked. A move from before the watching counts from the text there is now.
 */
export function pageText(event: 'load' | 'move' | 'look'): { moved: boolean; changed: boolean; mark: string } {
  type Watch = { address: string; text: string; before?: string; assumed?: boolean; look: () => void };
  const w = window as unknown as { __rznPageText?: Watch };
  const address = () => location.href.replace(/#(?![/!]).*$/, ''); // `pageAddress` (address.ts)
  const text = () => {
    const root = document.querySelector('article') || document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
    return root ? Array.from(root.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, pre'), block => block.textContent).join('\n') : '';
  };
  if (!w.__rznPageText) {
    const watch: Watch = w.__rznPageText = {
      address: address(), text: text(),
      look() {
        const now = address();
        if (now !== watch.address) { watch.before = watch.text; watch.assumed = false; watch.address = now; }
        watch.text = text();
      },
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    new MutationObserver(() => { timer ??= setTimeout(() => { timer = undefined; watch.look(); }, 500); })
      .observe(document, { childList: true, subtree: true, characterData: true });
  }
  const watch = w.__rznPageText;
  watch.look();
  if (event === 'move' && watch.before === undefined) { watch.before = watch.text; watch.assumed = true; }
  if (event === 'load' && watch.assumed) { watch.before = undefined; watch.assumed = false; }
  let hash = 0;
  for (let i = 0; i < watch.text.length; i++) hash = Math.imul(hash, 31) + watch.text.charCodeAt(i) | 0;
  const moved = watch.before !== undefined;
  return { moved, changed: !moved || watch.text !== watch.before, mark: `${watch.text.length} ${hash}` };
}

const LOOK_MS = 1_000, LOOKS = 15;

/** True once the tab shows the text of its address: at once after a load; after a move, when the text
 *  is another one and stayed the same for a second. False when that does not come within 15 s. */
export async function textArrived(tabId: number, event: 'load' | 'move', sleep: (ms: number) => Promise<unknown>, still: () => boolean): Promise<boolean> {
  const ask = async (why: Parameters<typeof pageText>[0]) => (await chrome.scripting.executeScript({ target: { tabId }, func: pageText, args: [why] }))[0]?.result;
  let seen = await ask(event);
  if (seen && !seen.moved) return true;
  for (let look = 0; look < LOOKS && still(); look++) {
    const last = seen?.mark;
    await sleep(LOOK_MS);
    seen = await ask('look');
    if (seen?.changed && seen.mark === last) return true;
  }
  return false;
}

/** Starts watching a page that is already open. */
export const watchText = async (tabId: number): Promise<void> => { await chrome.scripting.executeScript({ target: { tabId }, func: pageText, args: ['look'] }); };
