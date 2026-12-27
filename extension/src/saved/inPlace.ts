// What of a read workflow runs on a page the person has open. Used by the build (packagedScriptsBuild.ts).

/** Never run in place, whatever they declare: the person did not navigate, scroll or close a popup. */
const NOT_IN_PLACE = ['navigate_to_url', 'open_new_tab', 'infinite_scroll', 'scroll_window_to', 'dismiss_popups', 'capture_responses', 'wait_for_navigation'];
const SCRIPT_STEPS = ['execute_javascript', 'eval_main_world', 'eval_isolated_world'];

/** The manifest with only its reading steps. Its scripts are told that they run in place (`in_place`). */
export function inPlace(manifest: any): any {
  const kept = structuredClone(manifest);
  if (kept.side_effects?.some((effect: any) => effect.class === 'external_write')) throw new Error('a page is never saved with a workflow that writes');
  kept.steps = (kept.steps ?? []).filter(({ action }: any) => {
    const effects = action?.side_effects;
    return Array.isArray(effects) && effects.length > 0 && effects.every(effect => effect === 'read_only')
      && !NOT_IN_PLACE.includes(action.kind) && !action.kind.startsWith('scroll');
  });
  if (!kept.steps.length) throw new Error('nothing of the workflow runs in place');
  for (const { action } of kept.steps) {
    if (!SCRIPT_STEPS.includes(action.kind) || !action.inputs) continue;
    delete action.inputs.captured_responses;
    action.inputs.params = { ...action.inputs.params, in_place: true };
  }
  return kept;
}
