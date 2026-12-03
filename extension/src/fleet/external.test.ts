import { describe, expect, it, vi } from 'vitest';
import { externalReply, installExternalVersionReply } from './external';

describe('join page version reply', () => {
  it('answers rzn.version from app.rzn.ai with the version', () => {
    expect(externalReply({ type: 'rzn.version' }, 'https://app.rzn.ai/join', '0.1.6')).toEqual({ version: '0.1.6' });
  });
  it('gives no answer to another type, origin or shape', () => {
    expect(externalReply({ type: 'other' }, 'https://app.rzn.ai/join', '1')).toBeNull();
    expect(externalReply({ type: 'rzn.version' }, 'https://evil.example/join', '1')).toBeNull();
    expect(externalReply({ type: 'rzn.version' }, 'https://app.rzn.ai.evil.example/', '1')).toBeNull();
    expect(externalReply({ type: 'rzn.version' }, 'http://app.rzn.ai/join', '1')).toBeNull();
    expect(externalReply({ type: 'rzn.version' }, undefined, '1')).toBeNull();
    expect(externalReply('rzn.version', 'https://app.rzn.ai/', '1')).toBeNull();
    expect(externalReply(null, 'https://app.rzn.ai/', '1')).toBeNull();
  });
  it('only calls sendResponse for an accepted message', () => {
    let cb!: (m: unknown, s: { url?: string }, send: (r: unknown) => void) => void;
    installExternalVersionReply({ addListener: (f) => (cb = f) }, () => '2.0.0');
    const send = vi.fn();
    cb({ type: 'x' }, { url: 'https://app.rzn.ai/join' }, send);
    expect(send).not.toHaveBeenCalled();
    cb({ type: 'rzn.version' }, { url: 'https://app.rzn.ai/join' }, send);
    expect(send).toHaveBeenCalledWith({ version: '2.0.0' });
  });
});
