/**
 * Prakiraan hujan ECMWF IFS per langkah untuk Jawa dan sekitarnya. Dipakai peramban dan scripts/prakiraan-model.ts (tanpa dependensi).
 */
import { DAS_CELLS } from "./dasCells.ts";
import { FRAME_COLS, FRAME_CORNERS, FRAME_ROWS } from "./frames.ts";

export const MODEL_PREFIX = "noaa-err/prakiraan-model/v1";
/** Grid 0,1 derajat; `north` dan `west` adalah PUSAT sel pertama. Seluas gambar hujan satelit (FRAME_CORNERS) ditambah dua sel, agar campurannya tidak bertepi. */
export const MODEL_GRID = { north: -3.8, west: 103.8, step: 0.1, rows: 75, cols: 135 } as const;
/** Berkas per langkah model selain IFS (scripts/prakiraan-langkah.ts); bentuknya RainModel. */
export const stepsKey = (model: string) => `${MODEL_PREFIX}/langkah-${model}.json`;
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

/** Rata-rata tiap DAS (urutan DAS_CELLS) dari nilai di MODEL_GRID, dibulatkan. */
export const dasMeans = (cells: readonly number[]): number[] => dasWeights().map((w) => Math.round([...w].reduce((a, [i, k]) => a + cells[i]! * k, 0)));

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
  const dasMm = mm.map(dasMeans);
  return { format: 1, run, published, grid: { ...MODEL_GRID }, times: steps.map((s) => s.time), mm, das: DAS_CELLS.map((d) => d.name), dasMm };
}

/** Rentang waktu yang dijumlahkan: satu kolom tabel dan satu gambar peta. */
export interface Period { from: number; to: number }

/** Awal 6 jam yang sedang berjalan (07, 13, 19, 01 WIB): jam mulai "Hari ini", sama untuk semua model karena AIFS dan AIGFS hanya punya langkah 6 jam. */
export const blockStart = (now: number) => Math.floor(now / (6 * HOUR)) * 6 * HOUR;

/** Hari yang ditampilkan: sisa hari ini mulai blockStart lalu paling banyak tujuh hari penuh, 07.00 sampai 07.00 WIB (= hari UTC). */
export function dailyPeriods(m: RainModel, now: number): Period[] {
  const start = Math.max(blockStart(now), m.run), end = m.times.at(-1)!, today = (Math.floor(now / DAY) + 1) * DAY;
  if (end < today) return [];
  const list: Period[] = [{ from: start, to: today }];
  for (let t = today; t + DAY <= end && list.length < 8; t += DAY) list.push({ from: t, to: t + DAY });
  return list;
}

/** Delapan rentang 3 jam sampai sekitar 24 jam setelah `base`, berbatas di jam langkah model (07, 10, 13 WIB, dan seterusnya). Yang pertama hanya sisanya. */
export function threeHourPeriods(base: number): Period[] {
  const first = (Math.floor(base / (3 * HOUR)) + 1) * 3 * HOUR;
  return Array.from({ length: 8 }, (_, i) => ({ from: i ? first + (i - 1) * 3 * HOUR : base, to: first + i * 3 * HOUR }));
}

/** Laju rata-rata (mm/jam) langkah model yang memuat 10 menit sebelum `time`; `values` = m.mm atau m.dasMm. Null di luar jangkauan. */
export function stepRate(m: RainModel, values: number[][], column: number, time: number): number | null {
  const i = m.times.findIndex((t) => t >= time), start = i > 0 ? m.times[i - 1]! : m.run;
  return i < 0 || time <= start ? null : (values[i]![column]! / 100 / (m.times[i]! - start)) * HOUR;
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

/** Indeks sel yang memuat koordinat, sama dengan kotak yang tergambar di peta; null bila di luar grid. */
export function modelCell({ north, west, step, rows, cols }: RainModel["grid"], lat: number, lon: number): number | null {
  const r = Math.round((north - lat) / step), c = Math.round((lon - west) / step);
  return r < 0 || c < 0 || r >= rows || c >= cols ? null : r * cols + c;
}

/** Masih layak ditampilkan? */
export const usableModel = (m: RainModel, now: number) => now - m.run <= MODEL_MAX_AGE && dailyPeriods(m, now).length > 0;

/** Sudut gambar grid untuk peta: kiri atas, kanan atas, kanan bawah, kiri bawah. */
export function modelCorners({ north, west, step, rows, cols }: RainModel["grid"]): [[number, number], [number, number], [number, number], [number, number]] {
  const t = north + step / 2, l = west - step / 2, b = t - rows * step, r = l + cols * step;
  return [[l, t], [r, t], [r, b], [l, b]];
}
