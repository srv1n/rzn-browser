import { serverScript } from '../../src/serverScript';

/** Why a server job cannot do this step, or nothing. Keys and typing without `use_cdp` go through the page. */
export async function stepRefusal(workflow: string, step: any): Promise<string | undefined> {
  if (step.type === 'upload_file') return 'upload_file needs the desktop app';
  if (step.use_cdp === true || step.backend === 'cdp' || step.execution_backend === 'cdp' || step.type === 'take_screenshot') return `${step.type} uses the debugger`;
  if (typeof step.script === 'string') return serverScript(step, workflow, step.use_cdp_eval === true).then(() => undefined, error => error.message);
}
