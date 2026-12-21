/**
 * Hujan harian beberapa model cuaca, dan rata-ratanya ("gabungan"), untuk tujuh hari penuh setelah hari ini. Dibuat scripts/prakiraan-gabungan.ts dan
 * dibaca halaman Prakiraan (tanpa dependensi). Alasan memakai rata-rata: docs/data-processing/prakiraan-hujan.md.
 */
import { dailyPeriods, dasMeans, dasSum, gridSum, MODEL_GRID, MODEL_MAX_AGE, MODEL_PREFIX, type Period, type RainModel } from "./rainModel.ts";

export const MEAN_MODELS = ["ifs", "aifs", "gfs", "aigfs"] as const;
export type MeanModel = (typeof MEAN_MODELS)[number];
export const MEAN_KEY = `${MODEL_PREFIX}/harian.json`;
/** Berkas satu model, bentuknya sama; ECMWF IFS dibaca dari ifs.json. */
export const modelKey = (m: MeanModel) => `${MODEL_PREFIX}/harian-${m}.json`;
/** Sama dengan ForecastModel di @sih/shared, yang tidak dapat diimpor di sini karena berkas ini juga jalan di repo publik. */
export type DailyChoice = MeanModel | "gabungan";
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
  /** Hanya berkas satu model: sisa hari ini, mulai `from` (batas 6 jam) sampai 07.00 WIB. */
  today?: { from: number; mm: number[]; dasMm: number[] };
}

/** Tujuh awal hari setelah hari yang sedang berjalan. */
export const meanDays = (now: number) => Array.from({ length: MEAN_DAYS }, (_, i) => (Math.floor(now / DAY) + 1 + i) * DAY);

/** Satu model: hujan (mm) tiap sel untuk tiap hari di `meanDays`. */
export interface ModelDays { name: MeanModel; run: number; published: number; days: readonly ArrayLike<number>[]; /** Sisa hari ini. */ today?: { from: number; mm: ArrayLike<number> } }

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
  const today = models.length === 1 ? models[0]!.today : undefined;
  const left = today && Array.from(today.mm, (v) => Math.round(Math.max(0, v) * 100));
  return { ...(left && { today: { from: today!.from, mm: left, dasMm: dasMeans(left) } }), format: 1, published: Math.max(...models.map((m) => m.published)), grid: { ...MODEL_GRID }, runs: Object.fromEntries(models.map((m) => [m.name, m.run])), das, days };
}

/** Satu kolom tampilan Harian: hujan (mm) tiap sel dan tiap DAS menurut `das` pada model IFS; null bila model pilihan tidak punya datanya. */
export interface OutlookDay { period: Period; cells: number[] | null; das: (number | null)[] }

/**
 * Hari yang ditampilkan untuk pilihan `choice`; `file` = berkas pilihan itu (tidak perlu untuk IFS).
 * - gabungan: sisa hari ini dari IFS (gabungannya belum diuji untuk jam dekat). Hari yang tidak ada di berkas memakai IFS.
 * - satu model: hanya data model itu. Hari yang tidak ada dibiarkan kosong, agar angka model lain tidak tampil dengan nama yang salah.
 */
export function outlookDays(ifs: RainModel, choice: DailyChoice, file: DailyMean | null, now: number): { days: OutlookDay[]; models: MeanModel[]; published: number } {
  const own = (period: Period): OutlookDay => ({ period, cells: gridSum(ifs, period), das: ifs.das.map((_, i) => dasSum(ifs, i, period)) });
  const periods = dailyPeriods(ifs, now), plain = { days: periods.map(own), models: ["ifs"] as MeanModel[], published: ifs.published };
  if (choice === "ifs") return plain;
  const fresh = file && JSON.stringify(file.grid) === JSON.stringify(ifs.grid) && now - Math.min(...Object.values(file.runs)) <= MODEL_MAX_AGE + DAY / 4 ? file : null;
  const pick = (period: Period, d: { mm: number[]; dasMm: number[] }): OutlookDay => ({ period, cells: d.mm.map((v) => v / 100), das: ifs.das.map((name) => d.dasMm[fresh!.das.indexOf(name)]! / 100) });
  let used = false;
  const days = periods.map((period, i): OutlookDay => {
    const day = i ? fresh?.days.find((d) => d.from === period.from) : undefined;
    if (day) { used = true; return pick(period, day); }
    if (choice === "gabungan") return own(period);
    const today = !i && fresh?.today && Math.floor(fresh.today.from / DAY) === Math.floor(now / DAY) ? fresh.today : undefined;
    return today ? pick({ from: today.from, to: period.to }, today) : { period, cells: null, das: ifs.das.map(() => null) };
  });
  if (choice !== "gabungan") return { days, models: [choice], published: fresh?.published ?? ifs.published };
  return used ? { days, models: MEAN_MODELS.filter((m) => m === "ifs" || fresh!.runs[m] !== undefined), published: Math.max(ifs.published, fresh!.published) } : plain;
}
