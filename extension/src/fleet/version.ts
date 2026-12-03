// Pure update-notice logic for BFL-T-0040. Not wired into background.ts or the UI yet.

/** The part of the check-in reply (`FleetPollResponse`) this module reads. */
export interface PollVersionFields {
  min_extension_version?: string | null;
  extension_download_url?: string | null;
}

export interface UpdateNotice {
  /** True when this extension is below the server's minimum: show "Update needed". */
  updateNeeded: boolean;
  minVersion: string | null;
  downloadUrl: string | null;
}

export const NO_NOTICE: UpdateNotice = { updateNeeded: false, minVersion: null, downloadUrl: null };

/** Dotted numeric parts of a version ("0.4.1", optional leading "v"); null when unparseable. */
export function parseVersion(text: string): number[] | null {
  const m = /^v?(\d+(?:\.\d+)*)$/.exec(text.trim());
  return m ? m[1].split('.').map(Number) : null;
}

/** -1, 0 or 1 comparing numeric parts (missing parts are 0); null when either does not parse. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Decide the notice from a check-in reply and the running manifest version (pass
 * `chrome.runtime.getManifest().version`). No minimum, or a version that does not parse,
 * means no notice, matching the server. The notice clears itself once the reload brings a
 * manifest at or above the minimum.
 */
export function updateNoticeFor(reply: PollVersionFields | null | undefined, manifestVersion: string): UpdateNotice {
  const min = reply?.min_extension_version;
  if (!min) return NO_NOTICE;
  if (compareVersions(manifestVersion, min) !== -1) return NO_NOTICE;
  return { updateNeeded: true, minVersion: min, downloadUrl: reply?.extension_download_url || null };
}
