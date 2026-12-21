/**
 * Hujan harian rata-rata beberapa model cuaca untuk tujuh hari penuh setelah hari ini. Dibuat scripts/prakiraan-gabungan.ts dan
 * dibaca halaman Prakiraan (tanpa dependensi). Alasan memakai rata-rata: docs/data-processing/prakiraan-hujan.md.
 */
import { dailyPeriods, dasMeans, dasSum, gridSum, MODEL_GRID, MODEL_MAX_AGE, MODEL_PREFIX, type Period, type RainModel } from "./rainModel.ts";

export const MEAN_MODELS = ["ifs", "aifs", "gfs", "aigfs"] as const;
export type MeanModel = (typeof MEAN_MODELS)[number];
export const MEAN_LABELS: Readonly<Record<MeanModel, string>> = { ifs: "ECMWF IFS", aifs: "ECMWF AIFS", gfs: "NOAA GFS", aigfs: "NOAA AIGFS" };
export const MEAN_KEY = `${MODEL_PREFIX}/harian.json`;
export const MEAN_DAYS = 7;
const DAY = 86400;

export interface DailyMean {
  format: 1;
  /** Waktu terbit data terbaru di antara modelnya (detik). */
  published: number;
  grid: RainModel["grid"];
  /** Waktu mulai jalan tiap model yang dipakai (detik). */
  runs: Partial<Record<MeanModel, number>>;
  das: string[];
  /** Awal hari (UTC = 07.00 WIB), hujan tiap sel, dan rata-rata tiap DAS, semuanya 0,01 mm. */
  days: { from: number; mm: number[]; dasMm: number[] }[];
}

/** Tujuh awal hari setelah hari yang sedang berjalan. */
export const meanDays = (now: number) => Array.from({ length: MEAN_DAYS }, (_, i) => (Math.floor(now / DAY) + 1 + i) * DAY);

/** Satu model: hujan (mm) tiap sel untuk tiap hari di `meanDays`. */
export interface ModelDays { name: MeanModel; run: number; published: number; days: readonly ArrayLike<number>[] }

export function buildDailyMean(from: readonly number[], models: readonly ModelDays[], das: string[]): DailyMean {
  const size = MODEL_GRID.rows * MODEL_GRID.cols;
  if (!models.length) throw new Error("Tidak ada model untuk dirata-ratakan");
  for (const m of models) if (m.days.length !== from.length || m.days.some((d) => d.length !== size)) throw new Error(`Ukuran data ${m.name} tidak sesuai`);
  const days = from.map((start, d) => {
    const mm = Array.from({ length: size }, (_, i) => {
      const v = models.reduce((a, m) => a + Math.max(0, m.days[d]![i]!), 0) / models.length;
      if (!Number.isFinite(v)) throw new Error("Nilai prakiraan tidak sah");
      return Math.round(v * 100);
    });
    return { from: start, mm, dasMm: dasMeans(mm) };
  });
  return { format: 1, published: Math.max(...models.map((m) => m.published)), grid: { ...MODEL_GRID }, runs: Object.fromEntries(models.map((m) => [m.name, m.run])), das, days };
}

/** Satu kolom tampilan Harian: hujan (mm) tiap sel dan tiap DAS menurut `das` pada model IFS. */
export interface OutlookDay { period: Period; cells: number[]; das: number[] }

/**
 * Hari yang ditampilkan: sisa hari ini dari IFS, lalu tujuh hari dari rata-rata model. Hari yang tidak ada di `mean` (belum ada,
 * terlambat, atau baru berganti hari) memakai IFS, supaya tabelnya tetap utuh.
 */
export function outlookDays(ifs: RainModel, mean: DailyMean | null, now: number): { days: OutlookDay[]; models: MeanModel[]; published: number } {
  const fresh = mean && JSON.stringify(mean.grid) === JSON.stringify(ifs.grid) && now - Math.min(...Object.values(mean.runs)) <= MODEL_MAX_AGE + DAY / 4 ? mean : null;
  let used = false;
  const days = dailyPeriods(ifs, now).map((period): OutlookDay => {
    const day = period.to - period.from === DAY ? fresh?.days.find((d) => d.from === period.from) : undefined;
    if (!day) return { period, cells: gridSum(ifs, period) ?? [], das: ifs.das.map((_, i) => dasSum(ifs, i, period) ?? 0) };
    used = true;
    return { period, cells: day.mm.map((v) => v / 100), das: ifs.das.map((name) => day.dasMm[fresh!.das.indexOf(name)]! / 100) };
  });
  return used ? { days, models: MEAN_MODELS.filter((m) => m === "ifs" || fresh!.runs[m] !== undefined), published: Math.max(ifs.published, fresh!.published) } : { days, models: ["ifs"], published: ifs.published };
}
