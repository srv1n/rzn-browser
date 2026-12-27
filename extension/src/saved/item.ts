// The items a reader gives, and which of them can be saved.

export type Item = Record<string, any> & { key: string };

/** A page read only in part is saved too, if that part holds any text. */
export const isReadable = (item: Item): boolean => item.truncated == null || item.blocks.some((block: any) => block.text.trim());

/** Why the server would not take this item; null when it is well-formed (the
 *  rules of crates/rzn_core/src/item_contract.rs that need no schema). */
export function itemProblem(item: any): string | null {
  if (item?.type !== 'rzn.item/v2') return 'type';
  if (!/^[a-z0-9.-]+:[a-z0-9_]+:\S+$/.test(String(item.key ?? ''))) return 'key';
  if (new TextEncoder().encode(item.key).length > 1024) return 'key is too long to remove later';
  for (const name of ['kind', 'url']) if (typeof item[name] !== 'string' || !item[name].trim()) return name;
  for (const name of ['author', 'published_in']) if (typeof item[name]?.name !== 'string' || !item[name].name.trim()) return name;
  if (item.published_at != null && !isDate(item.published_at)) return 'published_at';
  const { blocks } = item;
  if (!Array.isArray(blocks) || !blocks.length || item.document != null) return 'blocks';
  const seen = new Set<string>();
  for (const block of blocks) {
    if (typeof block?.id !== 'string' || !block.id.trim() || seen.has(block.id)) return 'block id';
    if (typeof block.kind !== 'string' || !block.kind.trim() || typeof block.text !== 'string') return 'block';
    if (block.parent != null && !seen.has(block.parent)) return 'block parent';
    if (block.published_at != null && !isDate(block.published_at)) return 'block date';
    if (!plainFields(block.fields)) return 'block fields';
    seen.add(block.id);
  }
  return plainFields(item.fields) ? null : 'fields';
}
const isDate = (text: unknown) => typeof text === 'string' && /^\d{4}-\d\d-\d\d[Tt ]\d\d:\d\d:\d\d(\.\d+)?([Zz]|[+-]\d\d:\d\d)$/.test(text) && !Number.isNaN(Date.parse(text.replace(' ', 'T')));
const plainFields = (fields: any) => fields == null || Object.values(fields).every(value =>
  (Array.isArray(value) ? value : [value]).every(one => ['string', 'number', 'boolean'].includes(typeof one)));

/** Half of a character, as a cut text can end in, makes the server refuse the whole push. */
const wellFormed = (output: any) => JSON.parse(JSON.stringify(output ?? null), (_, value) => typeof value === 'string' ? value.replace(/\p{Surrogate}/gu, '\uFFFD') : value);

/** One item, or the items of a page of them. The account that read them is not part of what is saved. */
export function itemsOf(read: any): Item[] {
  const output = wellFormed(read);
  if (output?.type === 'rzn.items/v2') return Array.isArray(output.items) ? output.items : [];
  if (output?.type !== 'rzn.item/v2') throw new Error(`the read returned ${output?.type}, not rzn.item/v2`);
  const { account: _, ...item } = output;
  return [item];
}
