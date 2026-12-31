import type { RpcClient } from '../shared';

type Change = { method: string; params: Record<string, unknown>; after?: () => void };
type State = { change: Change; status: 'saving' | 'saved' | 'error'; error?: string };

// Keep the intended value and retry action across status polls and unrelated edits.
export function accountSaves(root: HTMLElement, call: RpcClient, render: () => Promise<void>, checking: Set<string>) {
  const states = new Map<string, State>();
  let siteWrites = Promise.resolve();
  function paint(selector: string, state: State) {
    const control = root.querySelector<HTMLInputElement>(selector);
    if (!control) return;
    const { params } = state.change;
    if (control.type === 'checkbox') {
      control.disabled = state.status === 'saving';
      if (state.status !== 'saved') control.checked = Boolean(params.enabled ?? params.on ?? params.join);
    }
    if (control.matches?.('[data-site-row]')) {
      control.querySelectorAll('button').forEach(button => {
        if (!button.closest('[data-save-note]')) button.disabled = state.status === 'saving' || checking.has(control.dataset.siteRow!);
      });
    }
    const host = control.closest<HTMLElement>('.site-account, .card, .banner');
    if (!host) return;
    host.querySelectorAll<HTMLElement>('[data-save-note]').forEach(note => {
      if (note.dataset.saveNote === selector) note.remove();
    });
    const note = document.createElement('div');
    note.dataset.saveNote = selector;
    note.className = 'save-note ' + state.status;
    note.setAttribute('role', 'status');
    note.textContent = state.status === 'saved' ? 'Saved' : 'Saving…';
    if (state.status === 'error') {
      const input = host.querySelector<HTMLInputElement>('[data-handle-input]');
      if (input && params.source === 'typed') input.value = String(params.handle);
      note.textContent = "Couldn't save. " + (state.error || '') + ' ';
      const retry = document.createElement('button');
      retry.textContent = 'Try again';
      retry.onclick = () => save(selector, state.change);
      note.append(retry);
    }
    host.append(note);
  }
  function refresh() {
    states.forEach((state, selector) => paint(selector, state));
    const done = root.querySelector<HTMLButtonElement>('[data-finish-setup]');
    // Keep a failed add available for retry; unrelated errors never block setup.
    if (done) done.disabled = checking.size > 0 || [...states.values()].some(state =>
      state.status === 'saving' || (state.status === 'error' && state.change.method === 'account.add_site'));
  }
  async function save(selector: string, change: Change) {
    if (states.get(selector)?.status === 'saving') return;
    const state: State = { change, status: 'saving' };
    states.set(selector, state);
    refresh();
    try {
      // Site writes replace the whole list. Two reads can finish together.
      const write = () => call(change.method, change.params);
      const site = selector.startsWith('[data-site-row=');
      const pending = site ? siteWrites.then(write) : write();
      if (site) siteWrites = pending.then(() => {}, () => {});
      const reply = await pending;
      if (reply?.ok === false) throw new Error('Try the change again.');
      change.after?.();
      state.status = 'saved';
    } catch (cause) {
      state.status = 'error';
      state.error = cause instanceof Error ? cause.message : '';
    }
    refresh();
    if (state.status === 'saved') {
      setTimeout(() => {
        if (states.get(selector) !== state) return;
        states.delete(selector);
        root.querySelectorAll<HTMLElement>('[data-save-note]').forEach(note => {
          if (note.dataset.saveNote === selector) note.remove();
        });
      }, 3500);
      await render();
    }
  }
  return { save, refresh };
}
export type Save = ReturnType<typeof accountSaves>['save'];
