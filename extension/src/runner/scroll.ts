type Probe = { document_token: string; href: string; keys: string[]; end: boolean; height: number };
type StopReason = 'target' | 'end' | 'no_progress' | 'deadline' | 'scroll_limit';

function integer(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

/** Opt-in runner path for infinite_scroll. Content messages do no waiting. */
export async function runScroll(
  params: any,
  timeoutMs: number,
  execute: (params: any) => Promise<any>,
  isCancelled: () => boolean,
): Promise<any> {
  const { progress, target_count, target_selector, max_scrolls, scroll_delay } = params.step;
  const noProgress = progress?.no_progress_rounds;
  const budget = progress?.budget_ms;
  if (typeof progress?.url !== 'string' || typeof target_selector !== 'string' || !target_selector.trim() ||
      !integer(target_count, 1, 500) || !integer(max_scrolls, 1, 100) || !integer(scroll_delay, 1, 30_000) ||
      !integer(noProgress, 2, max_scrolls) || !integer(budget, 1, 120_000)) {
    return { success: false, error_code: 'invalid_scroll_progress', error: 'Invalid bounded scroll inputs' };
  }

  const deadline = performance.now() + Math.min(budget, timeoutMs);
  let first: Probe | undefined;
  let sample: Probe | undefined;
  const seen = new Set<string>();
  let rounds = 0;
  let stalls = 0;

  // Use the broker's existing session/tab ownership and per-document checks. In addition,
  // each individual probe verifies the originally observed page before applying movement.
  const probe = async (move?: 'up' | 'down'): Promise<Probe | undefined> => {
    if (isCancelled()) throw new Error('scroll_cancelled');
    const left = deadline - performance.now();
    if (left <= 0) return undefined;
    const reply = await execute({ ...params, step: {
      type: 'probe_scroll', progress, target_count, target_selector, move,
      expected_document: first?.document_token, expected_href: first?.href,
      timeout_ms: Math.ceil(left), deadline_epoch_ms: performance.timeOrigin + deadline,
    } });
    if (isCancelled()) throw new Error('scroll_cancelled');
    const value = reply?.result;
    if (value?.rejected === 'scroll_deadline') return undefined;
    if (value?.rejected === 'scroll_identity_changed') {
      throw new Error('scroll_identity_changed: document no longer matches the requested list');
    }
    if (reply?.success === false || !value || !Array.isArray(value.keys)) {
      throw new Error(reply?.error || reply?.error_msg || 'scroll_probe_failed');
    }
    if (performance.now() >= deadline) return undefined;
    first ??= value;
    sample = value;
    return value;
  };

  const collect = (page: Probe) => {
    const before = seen.size;
    for (const key of page.keys) seen.add(key);
    return seen.size > before;
  };
  const result = (stop_reason: StopReason) => ({ success: true, result: {
    stop_reason, scrolls_performed: rounds, items_found: sample?.keys.length ?? 0,
    distinct_items_seen: seen.size, final_height: sample?.height ?? 0,
  } });
  const stop = (page: Probe): StopReason | undefined => {
    if (page.keys.length >= target_count) return 'target';
    if (page.end) return 'end';
    return undefined;
  };
  const pause = (until: number) => new Promise<void>(resolve =>
    setTimeout(resolve, Math.max(0, Math.min(100, until - performance.now()))));

  try {
    const initial = await probe();
    if (!initial) return result('deadline');
    collect(initial);
    const initialStop = stop(initial);
    if (initialStop) return result(initialStop);

    while (rounds < max_scrolls) {
      // Once a list stops, give the site another scroll event instead of waiting at the same bottom.
      let advanced = false;
      if (stalls) {
        const lifted = await probe('up');
        if (!lifted) return result('deadline');
        advanced = collect(lifted);
        const reason = stop(lifted);
        if (reason) return result(reason);
        await pause(deadline);
      }
      const beforeScroll = await probe('down');
      if (!beforeScroll) return result('deadline');
      const immediate = stop(beforeScroll);
      advanced = collect(beforeScroll) || advanced;
      if (immediate) return result(immediate);
      rounds++;

      const observationEnd = Math.min(deadline, performance.now() + scroll_delay);
      while (performance.now() < observationEnd) {
        await pause(observationEnd);
        const observed = await probe();
        if (!observed) return result('deadline');
        advanced = collect(observed) || advanced;
        const reason = stop(observed);
        if (reason) return result(reason);
        if (advanced) break;
      }
      if (performance.now() >= deadline) return result('deadline');
      stalls = advanced ? 0 : stalls + 1;
      if (stalls >= noProgress) return result('no_progress');
    }
    return result('scroll_limit');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error_code: message.startsWith('scroll_identity_changed:') ? 'scroll_identity_changed' : 'scroll_failed', error: message };
  }
}
