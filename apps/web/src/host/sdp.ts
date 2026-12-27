/**
 * Bandwidth estimation starts at 300 kbit/s and takes seconds to climb, which looks like a blurry
 * desktop after every reconnect. On a LAN we know better, and Chromium accepts these hints.
 *
 * They go on the sound as well. Its settings are applied last and replace the video's for the whole
 * connection. Without a ceiling there, Chromium never looks for more than 5 Mbit/s.
 */
export function boostSdp(sdp: string, startKbps: number, maxKbps: number): string {
  const hint = `x-google-start-bitrate=${startKbps};x-google-min-bitrate=1000;x-google-max-bitrate=${maxKbps}`;
  const lines = sdp.split('\r\n');
  const out: string[] = [];
  let video = false;
  let audio = false;
  let withFmtp = new Set<string>();
  const opus = /^a=rtpmap:(\d+) opus\//im.exec(sdp)?.[1];
  const start = lines.findIndex((l) => l.startsWith('m=video'));
  if (start >= 0)
    withFmtp = new Set(
      lines.slice(start).flatMap((l) => (l.startsWith('a=fmtp:') ? [l.slice(7).split(' ')[0] ?? ''] : [])),
    );
  for (const line of lines) {
    if (line.startsWith('m=')) {
      video = line.startsWith('m=video');
      audio = line.startsWith('m=audio');
    }
    if ((video && line.startsWith('a=fmtp:') && !/apt=/.test(line)) || (audio && line.startsWith(`a=fmtp:${opus} `))) {
      out.push(`${line};${hint}`);
      continue;
    }
    if (video && line.startsWith('b=')) continue;
    out.push(line);
    if (video && line.startsWith('c=')) out.push(`b=AS:${maxKbps}`);
    const codec = video && /^a=rtpmap:(\d+) (VP8|VP9|H264|H265|AV1)\//.exec(line);
    if (codec && !withFmtp.has(codec[1] ?? '')) out.push(`a=fmtp:${codec[1]} ${hint}`);
  }
  return out.join('\r\n');
}

interface Codec {
  mimeType: string;
  sdpFmtpLine?: string;
}

/**
 * Best first. The order matters because hardware encoders advertise particular H.264 profiles:
 * the popular default (Constrained Baseline) silently means software encoding on macOS.
 */
export function rankCodecs<T extends Codec>(codecs: readonly T[], banned: ReadonlySet<string>): T[] {
  const rank = (c: T): number => {
    const line = c.sdpFmtpLine ?? '';
    switch (c.mimeType.toLowerCase()) {
      case 'video/h265':
        return 0;
      case 'video/h264': {
        if (!line.includes('packetization-mode=1')) return 99;
        const profile = /profile-level-id=([0-9a-f]{4})/i.exec(line)?.[1]?.toLowerCase() ?? '';
        const at = ['6400', '640c', '4d00', '42e0', '4200'].indexOf(profile);
        return at < 0 ? 9 : 1 + at;
      }
      case 'video/vp8':
        return 20;
      case 'video/vp9':
        return 21;
      case 'video/rtx':
        return 50;
      default:
        return 99;
    }
  };
  return codecs.filter((c) => rank(c) < 99 && !banned.has(c.mimeType.toLowerCase())).sort((a, b) => rank(a) - rank(b));
}
