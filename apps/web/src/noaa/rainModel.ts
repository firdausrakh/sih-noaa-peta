/**
 * Prakiraan hujan dari model (ECMWF IFS, kelak GSMaP RIKEN) untuk Jawa dan sekitarnya. Satu bentuk berkas untuk semua sumber,
 * agar tampilan tidak perlu tahu sumbernya. Dipakai peramban dan scripts/prakiraan-model.ts (tanpa dependensi).
 */
import { DAS_CELLS } from "./dasCells.ts";
import { FRAME_COLS, FRAME_CORNERS, FRAME_ROWS } from "./frames.ts";

export const MODEL_PREFIX = "noaa-err/prakiraan-model/v1";
/** Grid 0,1 derajat; `north` dan `west` adalah PUSAT sel pertama. Seluas gambar hujan satelit (FRAME_CORNERS) ditambah dua sel, agar campurannya tidak bertepi. */
export const MODEL_GRID = { north: -3.8, west: 103.8, step: 0.1, rows: 75, cols: 135 } as const;
/** Data yang waktu mulai modelnya lebih tua dari ini tidak ditampilkan. */
export const MODEL_MAX_AGE = 36 * 3600;
const HOUR = 3600, DAY = 86400;

export interface RainModel {
  format: 1;
  /** Waktu mulai model dan waktu terbit datanya (detik). */
  run: number;
  published: number;
  grid: { north: number; west: number; step: number; rows: number; cols: number };
  /** Akhir tiap langkah (detik); langkah pertama dimulai pada `run`. */
  times: number[];
  /** Hujan tiap langkah, 0,01 mm, baris dari utara. */
  mm: number[][];
  das: string[];
  /** Rata-rata DAS tiap langkah, 0,01 mm: [langkah][DAS]. */
  dasMm: number[][];
}

const [WEST, NORTH] = FRAME_CORNERS[0], [EAST] = FRAME_CORNERS[1], SOUTH = FRAME_CORNERS[2][1];
let weights: Map<number, number>[] | null = null;
/** Bobot sel model tiap DAS = bagian luas DAS (sel 2 km) yang jatuh di sel model itu. */
function dasWeights(): Map<number, number>[] {
  return (weights ??= DAS_CELLS.map(({ runs }) => {
    const w = new Map<number, number>();
    let n = 0;
    for (const [row, from, to] of runs) for (let col = from; col < to; col++) {
      const lat = NORTH - ((row + 0.5) * (NORTH - SOUTH)) / FRAME_ROWS, lon = WEST + ((col + 0.5) * (EAST - WEST)) / FRAME_COLS;
      const r = Math.round((MODEL_GRID.north - lat) / MODEL_GRID.step), c = Math.round((lon - MODEL_GRID.west) / MODEL_GRID.step);
      if (r < 0 || c < 0 || r >= MODEL_GRID.rows || c >= MODEL_GRID.cols) throw new Error("Sel DAS di luar grid prakiraan");
      const i = r * MODEL_GRID.cols + c;
      w.set(i, (w.get(i) ?? 0) + 1);
      n++;
    }
    for (const [i, v] of w) w.set(i, v / n);
    return w;
  }));
}

/** Susun berkas dari hujan kumulatif sejak `run` (mm) pada tiap akhir langkah. */
export function buildModel(run: number, published: number, steps: { time: number; total: ArrayLike<number> }[]): RainModel {
  const size = MODEL_GRID.rows * MODEL_GRID.cols;
  if (!steps.length) throw new Error("Prakiraan tidak memuat satu langkah pun");
  const mm: number[][] = [];
  let before: ArrayLike<number> | null = null, at = run;
  for (const { time, total } of steps) {
    if (time <= at) throw new Error("Langkah prakiraan tidak berurutan");
    if (total.length !== size) throw new Error(`Ukuran grid prakiraan ${total.length}, seharusnya ${size}`);
    mm.push(Array.from({ length: size }, (_, i) => {
      const v = total[i]! - (before?.[i] ?? 0);
      if (!Number.isFinite(v)) throw new Error("Nilai prakiraan tidak sah");
      // Pembulatan berkas sumber dapat membuat kumulatif turun sedikit.
      return Math.max(0, Math.round(v * 100));
    }));
    before = total;
    at = time;
  }
  const dasMm = mm.map((cells) => dasWeights().map((w) => Math.round([...w].reduce((a, [i, k]) => a + cells[i]! * k, 0))));
  return { format: 1, run, published, grid: { ...MODEL_GRID }, times: steps.map((s) => s.time), mm, das: DAS_CELLS.map((d) => d.name), dasMm };
}

/** Rentang waktu yang dijumlahkan: satu kolom tabel dan satu gambar peta. */
export interface Period { from: number; to: number }

/** Awal langkah yang sedang berjalan pada `now`; null bila prakiraannya sudah habis. */
function currentStart(m: RainModel, now: number): number | null {
  const i = m.times.findIndex((t) => t > now);
  return i < 0 ? null : i ? m.times[i - 1]! : m.run;
}

/**
 * Kolom tabel. Prakiraan yang mencapai beberapa hari: sisa hari ini lalu paling banyak tiga hari penuh, 07.00 sampai 07.00 WIB
 * (= hari UTC). Prakiraan yang pendek (misalnya 12 jam): per 3 jam.
 */
export function periods(m: RainModel, now: number): { daily: boolean; list: Period[] } {
  const start = currentStart(m, now), end = m.times.at(-1)!;
  if (start === null) return { daily: false, list: [] };
  const dayEnd = (Math.floor(now / DAY) + 1) * DAY;
  if (end < dayEnd + DAY) {
    const list: Period[] = [];
    for (let t = start; t + 3 * HOUR <= end && list.length < 4; t += 3 * HOUR) list.push({ from: t, to: t + 3 * HOUR });
    return { daily: false, list };
  }
  const list: Period[] = [{ from: start, to: dayEnd }];
  for (let t = dayEnd; t + DAY <= end && list.length < 4; t += DAY) list.push({ from: t, to: t + DAY });
  return { daily: true, list };
}

/** Langkah yang tepat mengisi rentang; null bila batasnya tidak jatuh di batas langkah. */
function stepsIn(m: RainModel, p: Period): number[] | null {
  const out = m.times.flatMap((t, i) => ((i ? m.times[i - 1]! : m.run) >= p.from && t <= p.to ? [i] : []));
  const first = out[0], last = out.at(-1);
  if (first === undefined || last === undefined) return null;
  return (first ? m.times[first - 1] : m.run) === p.from && m.times[last] === p.to ? out : null;
}

/** Hujan (mm) tiap sel pada satu rentang. */
export function gridSum(m: RainModel, p: Period): number[] | null {
  const steps = stepsIn(m, p);
  return steps && m.mm[0]!.map((_, c) => steps.reduce((a, i) => a + m.mm[i]![c]!, 0) / 100);
}

/** Hujan rata-rata DAS (mm) pada satu rentang. */
export function dasSum(m: RainModel, das: number, p: Period): number | null {
  const steps = stepsIn(m, p);
  return steps && steps.reduce((a, i) => a + m.dasMm[i]![das]!, 0) / 100;
}

/** Hujan per langkah satu kolom data untuk grafik, mulai langkah yang sedang berjalan, paling jauh 48 jam. */
function series(m: RainModel, values: number[][], column: number, now: number): { time: number; mm: number }[] {
  const start = currentStart(m, now);
  if (start === null) return [];
  return m.times.flatMap((time, i) => (time > start && time <= start + 2 * DAY ? [{ time, mm: values[i]![column]! / 100 }] : []));
}
export const dasSeries = (m: RainModel, das: number, now: number) => series(m, m.dasMm, das, now);
export const cellSeries = (m: RainModel, cell: number, now: number) => series(m, m.mm, cell, now);

/** Indeks sel yang memuat koordinat, sama dengan kotak yang tergambar di peta; null bila di luar grid. */
export function modelCell({ north, west, step, rows, cols }: RainModel["grid"], lat: number, lon: number): number | null {
  const r = Math.round((north - lat) / step), c = Math.round((lon - west) / step);
  return r < 0 || c < 0 || r >= rows || c >= cols ? null : r * cols + c;
}

/** Masih layak ditampilkan? */
export const usableModel = (m: RainModel, now: number) => now - m.run <= MODEL_MAX_AGE && periods(m, now).list.length > 0;

/** Kelas hujan (mm): batas bawah dan warna, satu rona dari terang ke gelap agar tidak tertukar dengan skala mm/jam satelit. */
export const MODEL_CLASSES: readonly { min: number; label: string; color: readonly [number, number, number] }[] = [
  { min: 1, label: "1 sampai 5", color: [207, 226, 248] },
  { min: 5, label: "5 sampai 10", color: [163, 200, 240] },
  { min: 10, label: "10 sampai 20", color: [111, 168, 228] },
  { min: 20, label: "20 sampai 35", color: [63, 134, 210] },
  { min: 35, label: "35 sampai 50", color: [36, 100, 171] },
  { min: 50, label: "50 sampai 75", color: [22, 70, 128] },
  { min: 75, label: "75 atau lebih", color: [11, 44, 85] },
];
/** Warna kelas; null di bawah 1 mm. */
export const modelColor = (mm: number) => MODEL_CLASSES.filter((c) => mm >= c.min).at(-1)?.color ?? null;
/** Sudut gambar grid untuk peta: kiri atas, kanan atas, kanan bawah, kiri bawah. */
export function modelCorners({ north, west, step, rows, cols }: RainModel["grid"]): [[number, number], [number, number], [number, number], [number, number]] {
  const t = north + step / 2, l = west - step / 2, b = t - rows * step, r = l + cols * step;
  return [[l, t], [r, t], [r, b], [l, b]];
}
