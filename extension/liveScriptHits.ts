// Every script of the live workflows is on record in `live-workflows-reviewed.json` by the hash of its
// text, with one line on what it does, written after reading it. A new or changed script is not on
// record, so it fails the check until someone has read it. The search for clicks, submits, sent events
// and requests is only a hint for that reader: a script can act without any of these words.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ACTS = /\.click\b|\bon(?:click|submit)\b|\[\s*['"`]click['"`]|\bdispatchEvent\b|\brequestSubmit\b|\.submit\b|\[\s*['"`]submit['"`]|\bfetch\b|\bXMLHttpRequest\b|\bsendBeacon\b|\bWebSocket\b/g;
/** Steps that act on the page without a script. `dismiss_popups` clicks only the extension's own list of close buttons. */
const ACTING_STEPS = ['click_element', 'click', 'type_text', 'press_key', 'press_special_key', 'fill_input_field',
  'fill_and_submit', 'select_option', 'submit_input', 'submit_text_query', 'upload_file', 'same_origin_request'];

export interface Hit { workflow: string; step: string; line: number; text: string; script_sha256: string }
export interface Reviewed { script_sha256: string; used_by: string[]; does: string; by: string }
export interface Script { workflow: string; step: string; script_sha256: string }

export const reviewed: Reviewed[] = JSON.parse(readFileSync(fileURLToPath(new URL('./live-workflows-reviewed.json', import.meta.url)), 'utf8'));

function hashOf(step: any): string {
  const { inputs } = step.action;
  return createHash('sha256').update(typeof inputs?.script === 'string' ? inputs.script : JSON.stringify(step.action)).digest('hex');
}

export function scriptHits(manifest: any): Hit[] {
  const hits: Hit[] = [];
  for (const step of manifest.steps) {
    const { kind, custom_kind, inputs } = step.action;
    const text = typeof inputs?.script === 'string' ? inputs.script : JSON.stringify(step.action);
    const at = { workflow: manifest.id, step: step.id, script_sha256: hashOf(step) };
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

/** Every script of a workflow, and every step that acts on the page without one. */
export function liveScripts(manifest: any): Script[] {
  return manifest.steps.filter((step: any) => typeof step.action.inputs?.script === 'string' ||
    ACTING_STEPS.includes(step.action.kind) || ACTING_STEPS.includes(step.action.custom_kind))
    .map((step: any) => ({ workflow: manifest.id, step: step.id, script_sha256: hashOf(step) }));
}

/** The scripts nobody has read as they are now. */
export function unread(scripts: Script[], known = reviewed): Script[] {
  return scripts.filter(script => !known.some(row => row.script_sha256 === script.script_sha256
    && row.used_by.includes(`${script.workflow} ${script.step}`) && row.does.trim() && row.by.trim()));
}
