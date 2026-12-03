import { describe, expect, it } from 'vitest';
import { compareVersions, updateNoticeFor } from './version';

describe('compareVersions', () => {
  it('compares numeric parts, not text', () => {
    expect(compareVersions('0.9.0', '0.10.0')).toBe(-1);
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
    expect(compareVersions('2.0.1', '2.0.0')).toBe(1);
  });
  it('returns null for unparseable input', () => {
    expect(compareVersions('dev', '1.0.0')).toBeNull();
    expect(compareVersions('1.0.0-beta', '1.0.0')).toBeNull();
  });
});

describe('updateNoticeFor', () => {
  const reply = { min_extension_version: '0.4.0', extension_download_url: 'https://x.test/e.zip' };
  it('shows the notice below the minimum with the link', () => {
    expect(updateNoticeFor(reply, '0.3.9')).toEqual({ updateNeeded: true, minVersion: '0.4.0', downloadUrl: 'https://x.test/e.zip' });
  });
  it('clears after an update to the minimum or above', () => {
    expect(updateNoticeFor(reply, '0.4.0').updateNeeded).toBe(false);
    expect(updateNoticeFor(reply, '0.5.0').updateNeeded).toBe(false);
  });
  it('shows no notice when the field is absent', () => {
    expect(updateNoticeFor({}, '0.0.1').updateNeeded).toBe(false);
    expect(updateNoticeFor(null, '0.0.1').updateNeeded).toBe(false);
  });
  it('shows no notice when a version does not parse', () => {
    expect(updateNoticeFor({ min_extension_version: 'abc' }, '0.1.0').updateNeeded).toBe(false);
    expect(updateNoticeFor(reply, 'dev').updateNeeded).toBe(false);
  });
  it('tolerates a missing link', () => {
    expect(updateNoticeFor({ min_extension_version: '1.0' }, '0.1').downloadUrl).toBeNull();
  });
});
