// Per-run notices from the helper, folded into the fleet's notifier (fleet/notify.ts): a started run
// or a single failed run says nothing; three failed runs in a row on one site notify once a day.
import { chromeNotifier, type Notifier } from '../fleet/notify';

export type FleetRunNotice = { job_id: string; run_id?: string; workflow_id: string; phase: 'started' | 'succeeded' | 'failed'; error_class?: string };

let shared: Notifier | undefined;
const notifier = () => (shared ??= chromeNotifier());

export async function handleFleetRunNotice(n: FleetRunNotice, using: Notifier = notifier()): Promise<void> {
  if (n.phase === 'started') return;
  await using.jobResult(n.workflow_id, n.phase === 'failed' ? 'failed' : 'succeeded');
}

export function installFleetNotificationClickHandler(using?: Notifier): void {
  chrome.notifications.onClicked.addListener((id) => void (using ?? notifier()).clicked(id));
}
