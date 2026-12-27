import { describe, expect, it } from 'vitest';
import { codeForChar, diffText } from '../src/device/typing.ts';
import { boostSdp, rankCodecs } from '../src/host/sdp.ts';

describe('diffText', () => {
  it.each([
    ['ab', 'abc', 0, 'c'],
    ['abc', 'ab', 1, ''],
    ['teh', 'the', 2, 'he'],
    ['a👍', 'a', 1, ''],
    ['a👍🏽', 'a👍', 1, ''],
    ['', '', 0, ''],
  ])('%j to %j', (before, after, deleted, inserted) => {
    expect(diffText(before, after)).toEqual({ deleted, inserted });
  });
});

describe('codeForChar', () => {
  it('finds keys for shortcuts', () => {
    expect(['c', 'C', '1', '/', 'é'].map(codeForChar)).toEqual(['KeyC', 'KeyC', 'Digit1', 'Slash', null]);
  });
});

const h264 = (profile: string, mode = 1) => ({
  mimeType: 'video/H264',
  sdpFmtpLine: `level-asymmetry-allowed=1;packetization-mode=${mode};profile-level-id=${profile}`,
});
describe('rankCodecs', () => {
  it('prefers what hardware encodes and drops what screens should not use', () => {
    const list: Array<{ mimeType: string; sdpFmtpLine?: string }> = [
      { mimeType: 'video/VP8' },
      h264('42e01f'),
      h264('42e01f', 0),
      { mimeType: 'video/AV1' },
      h264('640c1f'),
      { mimeType: 'video/rtx' },
      { mimeType: 'video/H265' },
    ];
    expect(rankCodecs(list, new Set()).map((c) => c.sdpFmtpLine?.slice(-6) ?? c.mimeType)).toEqual([
      'video/H265',
      '640c1f',
      '42e01f',
      'video/VP8',
      'video/rtx',
    ]);
    expect(rankCodecs(list, new Set(['video/h265', 'video/h264'])).map((c) => c.mimeType)).toEqual([
      'video/VP8',
      'video/rtx',
    ]);
  });
});

describe('boostSdp', () => {
  it('adds bandwidth hints to video, and to sound, which would otherwise undo them', () => {
    const sdp = [
      'v=0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'c=IN IP4 0.0.0.0',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10',
      'a=fmtp:63 111/111',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98',
      'c=IN IP4 0.0.0.0',
      'a=rtpmap:96 H264/90000',
      'a=fmtp:96 packetization-mode=1',
      'a=rtpmap:97 rtx/90000',
      'a=fmtp:97 apt=96',
      'a=rtpmap:98 VP8/90000',
      '',
    ].join('\r\n');
    const out = boostSdp(sdp, 8000, 40000).split('\r\n');
    const hint = 'x-google-start-bitrate=8000;x-google-min-bitrate=1000;x-google-max-bitrate=40000';
    expect(out).toContain(`a=fmtp:111 minptime=10;${hint}`);
    expect(out).toContain('a=fmtp:63 111/111');
    expect(out).toContain(`a=fmtp:96 packetization-mode=1;${hint}`);
    expect(out).toContain('a=fmtp:97 apt=96');
    expect(out).toContain(`a=fmtp:98 ${hint}`);
    expect(out.filter((l) => l === 'b=AS:40000')).toHaveLength(1);
    expect(out.at(-1)).toBe('');
  });
});
