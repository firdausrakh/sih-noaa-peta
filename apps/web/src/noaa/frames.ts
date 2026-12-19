/**
 * Frame hujan NOAA ERR untuk peta: jendela kotak peta dibaca dari berkas asli, lalu dijadikan gambar RGBA
 * berproyeksi Mercator (lintang antarbaris diambil ulang) untuk sumber gambar MapLibre.
 */
import { BlockReader, Hdf5, HttpRangeReader } from "./hdf5.ts";
import { ERR_BUCKET, GRID, listSlots, MIN_AREA_COVERAGE, RAIN_FILL, SLOT_SECONDS, type ErrSlot } from "./err.ts";

/** Jawa dan sekitarnya. Seluruhnya berada di satu chunk RRQPE (813x2250 sel), jadi biayanya setara membaca satu titik. */
export const MAP_BOX = { north: -4, south: -11, west: 104, east: 117 } as const;
const r0 = Math.round((GRID.latMax - MAP_BOX.north) / GRID.step), r1 = Math.round((GRID.latMax - MAP_BOX.south) / GRID.step);
const c0 = Math.round((MAP_BOX.west - GRID.lonMin) / GRID.step), c1 = Math.round((MAP_BOX.east - GRID.lonMin) / GRID.step);
export const FRAME_ROWS = r1 - r0, FRAME_COLS = c1 - c0;
/** Baris dan kolom grid global pada sel pertama frame. */
export const FRAME_ORIGIN = { row: r0, col: c0 } as const;

/** Sudut gambar (searah jarum jam dari barat laut) pada tepi sel, bukan pusat sel. */
const half = GRID.step / 2;
const top = GRID.latMax - r0 * GRID.step + half, bottom = top - FRAME_ROWS * GRID.step;
const left = GRID.lonMin + c0 * GRID.step - half, right = left + FRAME_COLS * GRID.step;
export const FRAME_CORNERS: [[number, number], [number, number], [number, number], [number, number]] = [[left, top], [right, top], [right, bottom], [left, bottom]];

/** Slot terbaru yang sudah terbit, mundur `hours` jam dari slot terakhir (bukan dari jam sekarang). */
export async function latestSlots(hours: number, opts: { fetcher?: typeof fetch; signal?: AbortSignal; now?: number } = {}): Promise<ErrSlot[]> {
  const now = opts.now ?? Date.now() / 1000;
  const all = await listSlots(now - hours * 3600 - 3600, now, opts);
  const last = all.at(-1)?.start;
  return last === undefined ? [] : all.filter((s) => s.start > last - hours * 3600 - SLOT_SECONDS);
}

/**
 * Laju mentah (0,1 mm/jam) pada kotak peta; sel isian atau bermutu buruk menjadi 0 (tidak digambar).
 * null bila sel sah di bawah MIN_AREA_COVERAGE: frame bolong tidak ditampilkan agar hujan tidak tampak hilang.
 */
export function cleanRain(rr: ArrayLike<number>, dq: ArrayLike<number>): Int16Array | null {
  const out = new Int16Array(rr.length);
  let valid = 0;
  for (let i = 0; i < out.length; i++) {
    const raw = rr[i]!, q = dq[i]!;
    if (raw === RAIN_FILL || raw < 0 || q < 0 || (q & 1) !== 0) continue;
    valid++;
    out[i] = raw;
  }
  return valid >= out.length * MIN_AREA_COVERAGE ? out : null;
}

export async function readFrame(slot: ErrSlot, opts: { fetcher?: typeof fetch } = {}): Promise<Int16Array | null> {
  const h = await Hdf5.open(new BlockReader(new HttpRangeReader(`${ERR_BUCKET}/${slot.key}`, opts.fetcher)));
  const [rr, dq] = await Promise.all([h.dataset("RRQPE"), h.dataset("DQF")]);
  if (rr.shape[0] !== GRID.rows || rr.shape[1] !== GRID.cols || rr.elemSize !== 2 || dq.elemSize !== 1) throw new Error("Grid atau tipe data NOAA ERR berbeda dari yang diharapkan");
  const [a, b] = await Promise.all([h.readRegion(rr, r0, r1, c0, c1), h.readRegion(dq, r0, r1, c0, c1)]);
  return cleanRain(a, b);
}

const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));

/** Baris grid sumber untuk setiap baris gambar, agar gambar yang direntang linear di Mercator tetap pada lintangnya. */
export function mercatorRows(rows = FRAME_ROWS, north = top, south = bottom): Int32Array {
  const yn = mercY(north), ys = mercY(south);
  return Int32Array.from({ length: rows }, (_, i) => {
    const lat = (2 * Math.atan(Math.exp(yn + ((i + 0.5) / rows) * (ys - yn))) - Math.PI / 2) * (180 / Math.PI);
    return Math.min(rows - 1, Math.max(0, Math.floor((north - lat) / GRID.step)));
  });
}

const srcRows = mercatorRows();

/** RGBA bernilai dari grid bersih (merah*256 + hijau = laju mentah, alfa 0 = tanpa hujan); diwarnai di peramban (recolor.ts). */
export function encodeFrame(grid: Int16Array): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(FRAME_ROWS * FRAME_COLS * 4);
  for (let y = 0; y < FRAME_ROWS; y++) {
    const base = srcRows[y]! * FRAME_COLS;
    for (let x = 0; x < FRAME_COLS; x++) {
      const raw = grid[base + x]!;
      if (raw > 0) out.set([raw >> 8, raw & 255, 0, 255], (y * FRAME_COLS + x) * 4);
    }
  }
  return out;
}

/** Keluaran penggambar frame di R2; Worker hanya mengalirkannya. */
export const PETA_PREFIX = "noaa-err/peta/v2";
export const PETA_HOURS = 3;
/** `das` = laju rata-rata tiap DAS (mm/jam), urutannya mengikuti `prakiraan.das`. */
export interface PetaFrame { t: number; file: string; das?: number[] }
export interface PetaManifest {
  frames: PetaFrame[];
  /** Prakiraan dari pergerakan hujan (nowcast.ts); tidak ada bila gerak tidak dapat dihitung. */
  prakiraan?: {
    /** Waktu frame pengamatan yang menjadi dasarnya. */
    t: number;
    das: string[];
    frames: PetaFrame[];
    /** Gambar prakiraan sebelumnya: baru dihapus pada jalan berikutnya, karena manifest lama masih dipegang peramban. */
    lama: string[];
  };
  /** Jam terakhir yang prakiraannya sudah dicatat untuk penilaian (nowcastLog.ts). */
  catat?: number;
}
