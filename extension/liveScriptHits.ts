// What a script of a read workflow could change on its site: clicks, form submits, sent events and its
// own requests. A search of the text, so it proves nothing about a script that hides one; it puts every
// plain one in front of a person. `live-workflows-reviewed.json` keeps what was looked at, by the hash
// of the script, so a changed script is looked at again.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ACTS = /\.click\b|\[\s*['"`]click['"`]|\bdispatchEvent\b|\brequestSubmit\b|\.submit\b|\[\s*['"`]submit['"`]|\bfetch\b|\bXMLHttpRequest\b|\bsendBeacon\b|\bWebSocket\b/g;
/** Steps that act on the page without a script. `dismiss_popups` clicks only the extension's own list of close buttons. */
const ACTING_STEPS = ['click_element', 'click', 'type_text', 'press_key', 'press_special_key', 'fill_input_field',
  'fill_and_submit', 'select_option', 'submit_input', 'submit_text_query', 'upload_file', 'same_origin_request'];

export interface Hit { workflow: string; step: string; line: number; text: string; script_sha256: string }
export interface Reviewed { workflow: string; step: string; script_sha256: string; reason: string; by: string }

export const reviewed: Reviewed[] = JSON.parse(readFileSync(fileURLToPath(new URL('./live-workflows-reviewed.json', import.meta.url)), 'utf8'));

export function scriptHits(manifest: any): Hit[] {
  const hits: Hit[] = [];
  for (const step of manifest.steps) {
    const { kind, custom_kind, inputs } = step.action;
    const text = typeof inputs?.script === 'string' ? inputs.script : JSON.stringify(step.action);
    const at = { workflow: manifest.id, step: step.id, script_sha256: createHash('sha256').update(text).digest('hex') };
    if (ACTING_STEPS.includes(kind) || ACTING_STEPS.includes(custom_kind)) hits.push({ ...at, line: 1, text: kind });
    if (typeof inputs?.script !== 'string') continue;
    text.split('\n').forEach((line: string, i: number) => {
      if (/^\s*\/\//.test(line)) return;
      for (const match of line.matchAll(ACTS)) {
        hits.push({ ...at, line: i + 1, text: line.slice(Math.max(0, match.index - 60), match.index + 40).trim() });
      }
    });
  }
  return hits;
}

/** The hits nobody has looked at in this very script. */
export function unreviewed(hits: Hit[], known = reviewed): Hit[] {
  return hits.filter(hit => !known.some(row => row.workflow === hit.workflow && row.step === hit.step
    && row.script_sha256 === hit.script_sha256 && row.reason.trim() && row.by.trim()));
}
