/** What a captured picture looks like, dot by dot: one or more planes, each stored row after row. */
export interface Pixels {
  /** As long as a multiple of four, so that it can be compared quickly. */
  data: Uint8Array<ArrayBuffer>;
  planes: readonly PlaneLayout[];
  height: number;
}

/** The first row and the one after the last. */
export type Rows = [from: number, to: number];

/** JPEG stores rows in groups of this many, so a piece that starts and ends there fits in without a seam. */
const GROUP = 16;

/** `spare` is memory that may be used again. */
export async function readPixels(f: VideoFrame, spare?: Uint8Array<ArrayBuffer>): Promise<Pixels> {
  const { width, height } = f.visibleRect ?? { width: f.displayWidth, height: f.displayHeight };
  try {
    const length = Math.ceil(f.allocationSize() / 4) * 4;
    const data = spare?.length === length ? spare : new Uint8Array(length);
    return { data, planes: await f.copyTo(data), height };
  } catch {
    // Some pictures on a graphics card have no format that can be copied, but all of them can be drawn.
    const ctx = new OffscreenCanvas(width, height).getContext('2d', { alpha: false, willReadFrequently: true });
    if (!ctx) throw new Error('no 2d canvas');
    ctx.drawImage(f, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    return { data: new Uint8Array(data.buffer), planes: [{ offset: 0, stride: width * 4 }], height };
  }
}

/** The rows in which two pictures differ. Exact, because a dot that is missed here stays wrong on the device. */
export function changedRows(a: Pixels, b: Pixels): Rows[] {
  if (a.data.length !== b.data.length || a.height !== b.height || a.planes.length !== b.planes.length)
    return [[0, b.height]];
  const [x, y] = [a, b].map(({ data }) => new Uint32Array(data.buffer, data.byteOffset, data.length / 4)) as [
    Uint32Array,
    Uint32Array,
  ];
  const changed = new Array<boolean>(Math.ceil(b.height / GROUP)).fill(false);
  b.planes.forEach(({ offset, stride }, i) => {
    const end = b.planes[i + 1]?.offset ?? b.data.length;
    // Colours are often stored for every second row only.
    const rows = end - offset < stride * b.height * 0.75 ? GROUP / 2 : GROUP;
    for (let g = 0; g < changed.length; g++) {
      const from = offset + g * rows * stride;
      const last = Math.ceil(Math.min(end, from + rows * stride) / 4);
      let at = from >> 2;
      while (at < last && x[at] === y[at]) at++;
      if (at < last) changed[g] = true;
    }
  });
  const out: Rows[] = [];
  changed.forEach((is, g) => {
    if (!is) return;
    const last = out[out.length - 1];
    const to = Math.min(b.height, (g + 1) * GROUP);
    // One piece is cheaper than two with a sliver between them.
    if (last && g * GROUP - last[1] <= GROUP) last[1] = to;
    else out.push([g * GROUP, to]);
  });
  return out;
}
