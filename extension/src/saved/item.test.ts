import { describe, expect, it } from 'vitest';
import { itemsOf } from './item';

describe('itemsOf', () => {
  it('replaces half a character, and leaves whole ones and written-out escapes', () => {
    const [item] = itemsOf({ type: 'rzn.item/v2', key: 'web:page:1', blocks: [{ id: 'a', text: 'cut \ud83d' }, { id: 'b', text: 'whole 😀 \\ud83d' }] });
    expect(item.blocks.map((block: any) => block.text)).toEqual(['cut \uFFFD', 'whole 😀 \\ud83d']);
  });
});
