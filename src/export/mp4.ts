/** Writes a plain MP4: table of contents first, so that every player knows the length, can jump and starts at once. */

type Bytes = Uint8Array<ArrayBuffer>;

export interface OutTrack {
  kind: 'vide' | 'soun';
  /** describes the codec: a box avc1 or mp4a */
  entry: Bytes;
  /** ticks per second of this track's clock */
  scale: number;
  /** ticks at the beginning that are not played; negative: the track starts that much later */
  skip: number;
  width?: number;
  height?: number;
}

interface Row extends OutTrack {
  size: number[];
  ticks: number[];
  /** numbers (from 1) of the pictures at which a player can start */
  keys: number[];
  /** pieces of the file that belong to this track: how many samples, where (from the start of the data) */
  chunks: { n: number; at: number }[];
}

/** 65536 = 1.0 */
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
/** clock of the whole film */
const FILM = 1000;
/** data is handed to the browser in pieces of this size, which it may move from memory to disk */
const PIECE = 8 << 20;

function join(parts: Bytes[]): Bytes {
  const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

const ascii = (s: string): Bytes => Uint8Array.from(s, (c) => c.charCodeAt(0));

export const u16 = (...n: number[]): Bytes => Uint8Array.from(n.flatMap((v) => [(v >> 8) & 255, v & 255]));

/** a whole list: a long video has more samples than a call may have arguments */
function list32(n: number[]): Bytes {
  const v = new DataView(new ArrayBuffer(4 * n.length));
  n.forEach((x, i) => v.setUint32(4 * i, x));
  return new Uint8Array(v.buffer);
}
export const u32 = (...n: number[]) => list32(n);

export const box = (type: string, ...parts: Bytes[]): Bytes => {
  const body = join(parts);
  return join([u32(body.length + 8), ascii(type), body]);
};

/** a box that begins with a version (0) and flags */
const full = (type: string, flags: number, ...parts: Bytes[]) => box(type, u32(flags), ...parts);

/** [value, value, …] -> [how often, value], … */
function runs(list: number[]): number[] {
  const out: number[] = [];
  for (const v of list)
    if (out.length && out[out.length - 1] === v) out[out.length - 2]++;
    else out.push(1, v);
  return out;
}

export class Mp4Writer {
  private rows: Row[] = [];
  private data: Blob[] = [];
  private piece: Bytes[] = [];
  private pieceBytes = 0;
  private bytes = 0;
  /** the track of the last sample */
  private current = -1;

  track(t: OutTrack): number {
    return this.rows.push({ ...t, size: [], ticks: [], keys: [], chunks: [] }) - 1;
  }

  /** The next sample (picture or bit of sound) of a track. Samples of one track in a row form one piece of the file. */
  add(track: number, sample: Bytes, ticks: number, key = false) {
    const row = this.rows[track];
    const last = row.chunks.at(-1);
    if (last && this.current === track) last.n++;
    else row.chunks.push({ n: 1, at: this.bytes });
    this.current = track;
    row.size.push(sample.length);
    row.ticks.push(ticks);
    if (key) row.keys.push(row.size.length);
    this.piece.push(sample);
    this.pieceBytes += sample.length;
    this.bytes += sample.length;
    if (this.pieceBytes > PIECE) this.store();
  }

  private store() {
    this.data.push(new Blob(this.piece));
    this.piece = [];
    this.pieceBytes = 0;
  }

  finish(): Blob {
    this.store();
    const rows = this.rows.filter((r) => r.size.length);
    const head = box('ftyp', ascii('isom'), u32(512), ascii('isomiso2avc1mp41'));
    // the length of the table doesn't depend on the numbers in it
    const long = this.bytes > 0xf0000000;
    const lead = head.length + this.moov(rows, 0, long).length + (long ? 16 : 8);
    const mdat = long
      ? join([u32(1), ascii('mdat'), u32(Math.floor((this.bytes + 16) / 2 ** 32), (this.bytes + 16) >>> 0)])
      : join([u32(this.bytes + 8), ascii('mdat')]);
    return new Blob([head, this.moov(rows, lead, long), mdat, ...this.data], { type: 'video/mp4' });
  }

  private moov(rows: Row[], lead: number, long: boolean): Bytes {
    const length = (r: Row) => Math.round(((r.ticks.reduce((s, t) => s + t, 0) - Math.max(0, r.skip)) / r.scale) * FILM);
    const late = (r: Row) => Math.max(0, Math.round((-r.skip / r.scale) * FILM));
    const film = Math.max(...rows.map((r) => late(r) + length(r)));
    return box(
      'moov',
      full('mvhd', 0, u32(0, 0, FILM, film, 0x10000), u16(0x100, 0), u32(0, 0, ...MATRIX, 0, 0, 0, 0, 0, 0, rows.length + 1)),
      ...rows.map((r, i) => {
        const sound = r.kind === 'soun';
        const edits = [...(late(r) ? [late(r), 0xffffffff, 0x10000] : []), length(r), Math.max(0, r.skip), 0x10000];
        return box(
          'trak',
          full('tkhd', 3, u32(0, 0, i + 1, 0, late(r) + length(r), 0, 0), u16(0, 0, sound ? 0x100 : 0, 0), u32(...MATRIX, (r.width ?? 0) << 16, (r.height ?? 0) << 16)),
          ...(r.skip ? [box('edts', full('elst', 0, u32(edits.length / 3, ...edits)))] : []),
          box(
            'mdia',
            full('mdhd', 0, u32(0, 0, r.scale, r.ticks.reduce((s, t) => s + t, 0)), u16(0x55c4, 0)),
            full('hdlr', 0, u32(0), ascii(r.kind), u32(0, 0, 0), ascii(sound ? 'SoundHandler\0' : 'VideoHandler\0')),
            box(
              'minf',
              sound ? full('smhd', 0, u32(0)) : full('vmhd', 1, u32(0, 0)),
              box('dinf', full('dref', 0, u32(1), full('url ', 1))),
              this.tables(r, lead, long),
            ),
          ),
        );
      }),
    );
  }

  private tables(r: Row, lead: number, long: boolean): Bytes {
    const times = runs(r.ticks);
    const perChunk: number[] = [];
    r.chunks.forEach((c, i) => {
      if (c.n !== r.chunks[i - 1]?.n) perChunk.push(i + 1, c.n, 1);
    });
    const at = r.chunks.map((c) => c.at + lead);
    return box(
      'stbl',
      full('stsd', 0, u32(1), r.entry),
      full('stts', 0, u32(times.length / 2), list32(times)),
      ...(r.keys.length ? [full('stss', 0, u32(r.keys.length), list32(r.keys))] : []),
      full('stsc', 0, u32(perChunk.length / 3), list32(perChunk)),
      full('stsz', 0, u32(0, r.size.length), list32(r.size)),
      long ? full('co64', 0, u32(at.length), list32(at.flatMap((a) => [Math.floor(a / 2 ** 32), a >>> 0]))) : full('stco', 0, u32(at.length), list32(at)),
    );
  }
}

/** The box that describes H.264 pictures. */
export function avc1(width: number, height: number, avcC: Bytes, color?: VideoColorSpaceInit): Bytes {
  const code = (table: Record<string, number>, v?: string | null) => table[v ?? ''] ?? 2;
  const colr = box(
    'colr',
    ascii('nclx'),
    u16(
      code({ bt709: 1, bt470bg: 5, smpte170m: 6 }, color?.primaries),
      code({ bt709: 1, smpte170m: 6, 'iec61966-2-1': 13 }, color?.transfer),
      code({ rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6 }, color?.matrix),
    ),
    new Uint8Array([color?.fullRange ? 128 : 0]),
  );
  return box(
    'avc1',
    u16(0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, width, height),
    u32(0x480000, 0x480000, 0),
    u16(1),
    new Uint8Array(32),
    u16(0x18, 0xffff),
    box('avcC', avcC),
    ...(color?.matrix ? [colr] : []),
  );
}

/** The box that describes AAC sound; config = AudioSpecificConfig. */
export function mp4a(channels: number, rate: number, bitrate: number, config: Bytes): Bytes {
  const tag = (id: number, ...parts: Bytes[]) => {
    const body = join(parts);
    return join([new Uint8Array([id, body.length]), body]);
  };
  const esds = tag(
    3,
    new Uint8Array([0, 1, 0]),
    tag(4, new Uint8Array([0x40, 0x15, 0, 0, 0]), u32(bitrate, bitrate), tag(5, config)),
    tag(6, new Uint8Array([2])),
  );
  return box('mp4a', u16(0, 0, 0, 1, 0, 0, 0, 0, channels, 16, 0, 0, rate, 0), full('esds', 0, esds));
}
