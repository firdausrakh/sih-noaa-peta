/**
 * Rata-rata hujan harian ECMWF IFS, ECMWF AIFS, NOAA GFS, dan NOAA AIGFS untuk tujuh hari setelah hari ini. Jalankan setelah
 * prakiraan-model.ts, karena IFS diambil dari hasilnya. Node 24+, dan Python dengan eccodes (variabel PYTHON).
 *
 *   node apps/web/scripts/prakiraan-gabungan.ts --dir <folder> | --bucket <nama R2> [--cek]
 *
 * Hasilnya harian.json (rata-rata) dan harian-<model>.json (tiap model, dengan sisa hari ini). Hanya jumlah kumulatif pada pukul
 * 00 UTC (07.00 WIB) dan tiap batas 6 jam yang tersisa hari ini yang diunduh. Model yang gagal atau terlambat dilewati dan dicoba lagi pada
 * jalan berikutnya. Sekali per hari UTC, ramalan tiap model di wilayah kerja disimpan untuk dinilai terhadap alat ukur hujan.
 */
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildDailyMean, MEAN_KEY, meanDays, modelKey, type DailyMean, type MeanModel, type ModelDays } from "../src/noaa/dailyMean.ts";
import { DAS_CELLS } from "../src/noaa/dasCells.ts";
import { blockStart, gridSum, MODEL_GRID, MODEL_MAX_AGE, MODEL_PREFIX, type RainModel } from "../src/noaa/rainModel.ts";
import { dirStore, r2Store, type Store } from "./noaa-store.ts";
import { grab, MIRRORS, pythonDecode, type Decode, type Opts } from "./prakiraan-model.ts";

const HOUR = 3600, DAY = 86400, RUN_EVERY = 6 * HOUR;
export const LOG_PREFIX = "noaa-err/prakiraan-harian/v1";
/** Wilayah kerja ditambah sekitar dua sel, pada MODEL_GRID. */
const LOG_BOX = { row: 31, col: 48, rows: 17, cols: 27 };

export interface Source {
  name: Exclude<MeanModel, "ifs">;
  mirrors: readonly string[];
  /** Jawaban yang berarti berkasnya belum ada. */
  missing: readonly number[];
  grib: (day: string, hh: string, step: number) => string;
  index: (grib: string) => string;
  /** Rentang bita pesan hujan kumulatif sejak awal jalan. */
  range: (index: string, step: number) => string | null;
}
const ecmwfRange = (index: string, step: number) => {
  const row = index.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { param: string; step: string; _offset: number; _length: number }).find((r) => r.param === "tp" && r.step === String(step));
  return row ? `bytes=${row._offset}-${row._offset + row._length - 1}` : null;
};
/** Indeks NOAA: `nomor:awal:tanggal:APCP:surface:0-1 day acc fcst:`; akhir pesan = awal pesan berikutnya. */
const noaaRange = (index: string) => {
  const rows = index.split("\n").filter(Boolean), i = rows.findIndex((r) => /:APCP:surface:0-\d+ (hour|day) acc fcst:/.test(r));
  if (i < 0) return null;
  const at = (r: string) => Number(r.split(":")[1]);
  return `bytes=${at(rows[i]!)}-${rows[i + 1] ? at(rows[i + 1]!) - 1 : ""}`;
};
const f3 = (step: number) => String(step).padStart(3, "0");
export const SOURCES: readonly Source[] = [
  { name: "aifs", mirrors: MIRRORS, missing: [404], grib: (d, h, s) => `${d}/${h}z/aifs-single/0p25/oper/${d}${h}0000-${s}h-oper-fc.grib2`, index: (g) => g.replace(/grib2$/, "index"), range: ecmwfRange },
  { name: "gfs", mirrors: ["https://storage.googleapis.com/global-forecast-system", "https://noaa-gfs-bdp-pds.s3.amazonaws.com"], missing: [404], grib: (d, h, s) => `gfs.${d}/${h}/atmos/gfs.t${h}z.pgrb2.0p25.f${f3(s)}`, index: (g) => `${g}.idx`, range: noaaRange },
  // NOMADS menjawab 403 untuk folder yang belum ada.
  { name: "aigfs", mirrors: ["https://nomads.ncep.noaa.gov/pub/data/nccf/com/aigfs/prod"], missing: [403, 404], grib: (d, h, s) => `aigfs.${d}/${h}/model/atmos/grib2/aigfs.t${h}z.sfc.f${f3(s)}.grib2`, index: (g) => `${g}.idx`, range: noaaRange },
];
const pathOf = (s: Source, run: number, step: number) => { const t = new Date(run * 1000).toISOString(); return s.grib(t.slice(0, 10).replaceAll("-", ""), t.slice(11, 13), step); };

/** Jalan terbaru yang sudah terbit sampai `end` (tetap, atau menurut waktu mulainya); null bila tidak ada yang cukup baru. */
export async function newestRunOf(s: Source, end: number | ((run: number) => number), now: number, o: Opts): Promise<number | null> {
  for (let run = Math.floor(now / RUN_EVERY) * RUN_EVERY; run > now - MODEL_MAX_AGE; run -= RUN_EVERY) {
    const res = await grab(s.index(pathOf(s, run, ((typeof end === "number" ? end : end(run)) - run) / HOUR)), null, o, s.mirrors, s.missing);
    if (res) { await res.body?.cancel(); return run; }
  }
  return null;
}

/** Hujan kumulatif sejak awal jalan pada tiap langkah (jam). */
export async function fetchTotals(s: Source, run: number, steps: readonly number[], decode: Decode, o: Opts): Promise<{ published: number; total: (step: number) => number[] }> {
  let published = run;
  const parts: Uint8Array[] = [];
  // Langkah 0 selalu nol dan tidak punya pesan hujan.
  for (const step of steps.filter((x) => x > 0)) {
    const grib = pathOf(s, run, step), index = await grab(s.index(grib), null, o, s.mirrors, s.missing);
    if (!index) throw new Error(`${s.index(grib)} tidak ada`);
    published = Math.max(published, Date.parse(index.headers.get("last-modified") ?? "") / 1000 || 0);
    const range = s.range(await index.text(), step);
    if (!range) throw new Error(`${grib}: tidak memuat curah hujan`);
    const res = await grab(grib, range, o, s.mirrors, s.missing);
    if (!res) throw new Error(`${grib} tidak ada`);
    parts.push(new Uint8Array(await res.arrayBuffer()));
  }
  const decoded = await decode(Buffer.concat(parts)), total = (step: number) => {
    if (step === 0) return decoded[0]!.total.map(() => 0);
    const d = decoded.find((x) => x.step === step);
    if (!d) throw new Error(`${s.name}: langkah ${step} jam hilang setelah dibaca`);
    return d.total;
  };
  return { published, total };
}

async function fetchDays(s: Source, run: number, rest: readonly number[], days: readonly number[], decode: Decode, o: Opts): Promise<ModelDays> {
  const at = (t: number) => (t - run) / HOUR, end = days.at(-1)! + DAY;
  const { published, total } = await fetchTotals(s, run, [...rest, ...days, end].map(at), decode, o);
  const between = (from: number, to: number) => { const a = total(at(from)), b = total(at(to)); return b.map((v, c) => v - a[c]!); };
  return { name: s.name, run, published, days: days.map((d) => between(d, d + DAY)), rest: rest.map((from) => ({ from, mm: between(from, days[0]!) })) };
}

const json = <T>(b: Uint8Array | null) => b && (JSON.parse(new TextDecoder().decode(b)) as T);
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

/** Naikkan bila isi berkasnya berubah bentuk, supaya dibuat ulang tanpa menunggu jalan model baru. */
const VERSION = 2;
/** `changed` = ada jalan model baru, atau harinya berganti. */
export async function run(store: Store, decode: Decode, opts: Opts & { check?: boolean } = {}): Promise<{ changed: boolean; mean?: DailyMean; failed: string[] }> {
  // Berkasnya kecil; server yang macet jangan sampai menghabiskan waktu pekerjaan.
  const o = { timeout: 15_000, ...opts };
  const now = o.now ?? Date.now() / 1000, days = meanDays(now), end = days.at(-1)! + DAY, failed: string[] = [];
  const rest: number[] = [];
  for (let t = blockStart(now); t < days[0]!; t += RUN_EVERY) rest.push(t);
  const ifs = json<RainModel>(await store.get(`${MODEL_PREFIX}/ifs.json`));
  const old = json<DailyMean & { versi?: number }>(await store.get(MEAN_KEY));
  const sums = ifs && now - ifs.run <= MODEL_MAX_AGE ? days.map((from) => gridSum(ifs, { from, to: from + DAY })) : [];
  const ifsDays = sums.length && sums.every((d) => d !== null) ? sums : null;
  const runs: Partial<Record<MeanModel, number>> = ifsDays ? { ifs: ifs!.run } : {};
  await Promise.all(SOURCES.map(async (s) => {
    try {
      const r = await newestRunOf(s, end, now, o);
      if (r !== null) runs[s.name] = r;
    } catch (e) { failed.push(`${s.name}: ${e instanceof Error ? e.message : e}`); }
  }));
  const names = Object.keys(runs) as MeanModel[];
  const changed = names.length > 0 && (old?.versi !== VERSION || old.days[0]?.from !== days[0] || names.some((n) => runs[n]! > (old.runs[n] ?? 0)));
  if (!changed || o.check) return { changed, failed };

  const models: ModelDays[] = ifsDays ? [{ name: "ifs", run: ifs!.run, published: ifs!.published, days: ifsDays }] : [];
  for (const s of SOURCES) {
    if (runs[s.name] === undefined) continue;
    try { models.push(await fetchDays(s, runs[s.name]!, rest, days, decode, o)); } catch (e) { failed.push(`${s.name}: ${e instanceof Error ? e.message : e}`); }
  }
  const das = DAS_CELLS.map((d) => d.name), mean = buildDailyMean(days, models, das);
  for (const m of models) if (m.name !== "ifs") await store.put(modelKey(m.name), bytes(buildDailyMean(days, [m], das)), "application/json");
  await store.put(MEAN_KEY, bytes({ ...mean, versi: VERSION }), "application/json");
  const key = `${LOG_PREFIX}/${new Date(now * 1000).toISOString().slice(0, 10).replaceAll("-", "/")}.json`;
  if (!(await store.get(key))) {
    const { row, col, rows, cols } = LOG_BOX, crop = (d: ArrayLike<number>) => Array.from({ length: rows * cols }, (_, i) => Math.round(d[(row + Math.floor(i / cols)) * MODEL_GRID.cols + col + (i % cols)]! * 100));
    await store.put(key, bytes({ format: 1, dibuat: Math.round(now), box: LOG_BOX, hari: days, model: models.map((m) => ({ nama: m.name, run: m.run, mm: m.days.map(crop) })) }), "application/json");
  }
  return { changed, mean, failed };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dir: { type: "string" }, bucket: { type: "string" }, cek: { type: "boolean" } } });
  const endpoint = process.env.R2_ENDPOINT;
  if (!values.dir === !values.bucket) throw new Error("Pakai salah satu: --dir <folder> atau --bucket <nama>");
  if (values.bucket && !endpoint) throw new Error("R2_ENDPOINT belum diisi");
  const work = await mkdtemp(join(tmpdir(), "gabungan-"));
  try {
    const r = await run(values.dir ? dirStore(values.dir) : r2Store(values.bucket!, endpoint!, work), pythonDecode(work), { check: values.cek });
    if (values.cek && process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `baru=${r.changed}\n`);
    for (const f of r.failed) console.log(`::warning::Dilewati, ${f}`);
    console.log(!r.changed ? "Belum ada data model yang lebih baru." : r.mean ? `Selesai: ${Object.entries(r.mean.runs).map(([n, t]) => `${n} ${new Date(t * 1000).toISOString().slice(0, 13)}`).join(", ")}` : "Ada data baru.");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
