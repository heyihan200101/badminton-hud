/** The samples of a track (pictures or bits of sound) of an MP4 / MOV file, in the order in which they have to be decoded. */
interface Samples {
  /** where each sample is in the file */
  offset: Float64Array;
  size: Uint32Array;
  /** when each one is shown or heard, in seconds on the clock of a <video> */
  time: Float64Array;
}

export interface VideoTrack extends Samples {
  config: VideoDecoderConfig;
  /** 1 = can be decoded without the ones before it */
  key: Uint8Array;
}

export interface SoundTrack extends Samples {
  /** the box mp4a that describes the sound */
  entry: Uint8Array<ArrayBuffer>;
  /** ticks per second, and how many of them each sample lasts */
  scale: number;
  ticks: Uint32Array;
}

type Box = [type: string, body: DataView];

function boxes(v: DataView, from = 0): Box[] {
  const all: Box[] = [];
  for (let p = from; p + 8 <= v.byteLength; ) {
    const n = v.getUint32(p);
    if (n < 8 || p + n > v.byteLength) break;
    all.push([ascii(v, p + 4), new DataView(v.buffer, v.byteOffset + p + 8, n - 8)]);
    p += n;
  }
  return all;
}

const ascii = (v: DataView, p: number) => String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));
const hex = (n: number) => n.toString(16).toUpperCase();

/** The box at the end of the path; throws if there is none. */
function find(v: DataView, ...path: string[]): DataView {
  let at = v;
  for (const type of path) {
    const box = boxes(at).find((b) => b[0] === type);
    if (!box) throw new Error(`no ${type}`);
    at = box[1];
  }
  return at;
}

const has = (v: DataView, type: string) => boxes(v).some((b) => b[0] === type);

/** The table of contents (moov); usually at the very end or the very beginning of the file. */
async function contents(file: Blob): Promise<DataView> {
  for (let p = 0; p + 16 <= file.size; ) {
    const head = new DataView(await file.slice(p, p + 16).arrayBuffer());
    let n = head.getUint32(0);
    if (n === 1) n = Number(head.getBigUint64(8));
    else if (n === 0) n = file.size - p;
    if (n < 8) break;
    if (ascii(head, 4) === 'moov') return new DataView(await file.slice(p + 8, p + n).arrayBuffer());
    p += n;
  }
  throw new Error('no moov');
}

function codecOf(entry: Box): VideoDecoderConfig {
  const [type, body] = entry;
  // the fixed part of a picture description is 78 bytes long, then come boxes
  const inner = boxes(body, 78);
  const extra = (t: string) => {
    const v = inner.find((b) => b[0] === t)?.[1];
    if (!v) throw new Error(`no ${t}`);
    return v;
  };
  const common = { codedWidth: body.getUint16(24), codedHeight: body.getUint16(26) };
  if (type === 'avc1' || type === 'avc3') {
    const c = extra('avcC');
    return { ...common, codec: `${type}.${[1, 2, 3].map((i) => hex(c.getUint8(i)).padStart(2, '0')).join('')}`, description: c };
  }
  if (type === 'hvc1' || type === 'hev1') {
    const c = extra('hvcC');
    const b = c.getUint8(1);
    let flags = 0;
    for (let i = 0; i < 32; i++) flags = (flags << 1) | ((c.getUint32(2) >>> i) & 1);
    const limits = [6, 7, 8, 9, 10, 11].map((i) => c.getUint8(i));
    while (limits.length && !limits.at(-1)) limits.pop();
    const parts = [
      type,
      `${['', 'A', 'B', 'C'][b >> 6]}${b & 31}`,
      hex(flags >>> 0),
      `${b & 32 ? 'H' : 'L'}${c.getUint8(12)}`,
      ...limits.map(hex),
    ];
    return { ...common, codec: parts.join('.'), description: c };
  }
  throw new Error(`codec ${type}`);
}

/** The first track of a kind: 'vide' or 'soun'. */
const trackOf = (moov: DataView, kind: string) =>
  boxes(moov).find(([type, b]) => type === 'trak' && ascii(find(b, 'mdia', 'hdlr'), 8) === kind)?.[1];

/** Read the video track of a file. Throws if it is anything but a plain MP4 / MOV with H.264 or H.265. */
export async function readTrack(file: Blob): Promise<VideoTrack> {
  const moov = await contents(file);
  const trak = trackOf(moov, 'vide');
  if (!trak) throw new Error('no video');

  // turned pictures: the <video> turns them back, the decoder doesn't
  const tkhd = find(trak, 'tkhd');
  const m = tkhd.getUint8(0) ? 52 : 40;
  if (tkhd.getInt32(m) !== 0x10000 || tkhd.getInt32(m + 4) || tkhd.getInt32(m + 12) || tkhd.getInt32(m + 16) !== 0x10000) throw new Error('turned');

  const { stbl, kind, offset, size, time } = readSamples(moov, trak);
  const n = size.length;
  const key = new Uint8Array(n);
  if (has(stbl, 'stss')) {
    const stss = find(stbl, 'stss');
    for (let i = 0; i < stss.getUint32(4); i++) key[stss.getUint32(8 + 4 * i) - 1] = 1;
  } else key.fill(1);
  return { config: codecOf(kind), offset, size, time, key };
}

/** The sound of a file if it is AAC in a plain MP4, null if the file has none. Throws if it is something else. */
export async function readSound(file: Blob): Promise<SoundTrack | null> {
  const moov = await contents(file);
  const trak = trackOf(moov, 'soun');
  if (!trak) return null;
  const { kind, scale, ticks, offset, size, time } = readSamples(moov, trak);
  const [type, body] = kind;
  // 28 bytes, then the box esds. MOV files have longer descriptions (version 1 or 2).
  if (type !== 'mp4a' || body.getUint16(8) || !boxes(body, 28).some(([t, b]) => t === 'esds' && isAac(b))) throw new Error(`sound ${type}`);
  const entry = new Uint8Array(body.byteLength + 8);
  entry.set(new Uint8Array(body.buffer, body.byteOffset - 8, body.byteLength + 8));
  return { entry, scale, ticks, offset, size, time };
}

/** esds: descriptions inside each other, each with a number, a length of 1 to 4 bytes and its contents. */
function isAac(esds: DataView): boolean {
  let p = 4;
  const open = () => {
    const id = esds.getUint8(p++);
    while (esds.getUint8(p++) & 128);
    return id;
  };
  if (open() !== 3) return false;
  const flags = esds.getUint8(p + 2);
  p += 3 + (flags & 128 ? 2 : 0) + (flags & 32 ? 2 : 0);
  // 0x40 = AAC
  return open() === 4 && esds.getUint8(p) === 0x40;
}

/** The tables of a track. */
function readSamples(moov: DataView, trak: DataView) {
  const mdhd = find(trak, 'mdia', 'mdhd');
  const scale = mdhd.getUint32(mdhd.getUint8(0) ? 20 : 12);
  const mvhd = find(moov, 'mvhd');
  const movieScale = mvhd.getUint32(mvhd.getUint8(0) ? 20 : 12);

  // the edit list says how much later than the file's own clock the track starts
  let delay = 0;
  if (has(trak, 'edts')) {
    const elst = find(trak, 'edts', 'elst');
    const long = elst.getUint8(0) === 1;
    let parts = 0;
    for (let i = 0, p = 8; i < elst.getUint32(4); i++, p += long ? 20 : 12) {
      const length = long ? Number(elst.getBigUint64(p)) : elst.getUint32(p);
      const start = long ? Number(elst.getBigInt64(p + 8)) : elst.getInt32(p + 4);
      if (start === -1) delay += length / movieScale;
      else if (parts++) throw new Error('cut');
      else delay -= start / scale;
    }
  }

  const stbl = find(trak, 'mdia', 'minf', 'stbl');
  const kinds = boxes(find(stbl, 'stsd'), 8);
  if (kinds.length !== 1) throw new Error('several codecs');

  const stsz = find(stbl, 'stsz');
  const same = stsz.getUint32(4);
  const n = stsz.getUint32(8);
  if (!n) throw new Error('no pictures');
  const size = new Uint32Array(n);
  for (let i = 0; i < n; i++) size[i] = same || stsz.getUint32(12 + 4 * i);

  const time = new Float64Array(n);
  const ticks = new Uint32Array(n);
  const stts = find(stbl, 'stts');
  for (let i = 0, k = 0, t = 0; i < stts.getUint32(4); i++)
    for (let c = stts.getUint32(8 + 8 * i); c > 0 && k < n; c--, k++) {
      time[k] = t;
      t += ticks[k] = stts.getUint32(12 + 8 * i);
    }
  if (has(stbl, 'ctts')) {
    const ctts = find(stbl, 'ctts');
    for (let i = 0, k = 0; i < ctts.getUint32(4); i++)
      for (let c = ctts.getUint32(8 + 8 * i); c > 0 && k < n; c--, k++) time[k] += ctts.getInt32(12 + 8 * i);
  }
  for (let i = 0; i < n; i++) time[i] = time[i] / scale + delay;

  // samples lie in chunks; stsc says how many are in each
  const offset = new Float64Array(n);
  const long = has(stbl, 'co64');
  const chunks = find(stbl, long ? 'co64' : 'stco');
  const stsc = find(stbl, 'stsc');
  const runs = stsc.getUint32(4);
  for (let c = 0, r = 0, k = 0; c < chunks.getUint32(4) && k < n; c++) {
    while (r + 1 < runs && stsc.getUint32(8 + 12 * (r + 1)) <= c + 1) r++;
    let p = long ? Number(chunks.getBigUint64(8 + 8 * c)) : chunks.getUint32(8 + 4 * c);
    for (let i = stsc.getUint32(12 + 12 * r); i > 0 && k < n; i--, k++) {
      offset[k] = p;
      p += size[k];
    }
  }
  return { stbl, kind: kinds[0], scale, ticks, offset, size, time };
}
