/**
 * Ambil prakiraan hujan ECMWF IFS 0,1 derajat (data terbuka, CC-BY-4.0) untuk Jawa dan sekitarnya. Node 24+, dan Python dengan
 * paket eccodes untuk membaca GRIB (variabel PYTHON, bawaan python3).
 *
 *   node apps/web/scripts/prakiraan-model.ts --dir <folder>            tulis ke folder lokal (uji)
 *   node apps/web/scripts/prakiraan-model.ts --bucket <nama R2>        tulis ke R2 (perlu R2_ENDPOINT dan AWS_*)
 *   ... --cek                                                          hanya periksa: menulis baru=true|false ke GITHUB_OUTPUT
 *
 * Hanya pesan hujan (tp) yang diunduh, lewat berkas indeks. Cermin Google didahulukan: arsip AWS sering menjawab 503.
 */
import { execFile } from "node:child_process";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { buildModel, MODEL_GRID, MODEL_PREFIX, type RainModel } from "../src/noaa/rainModel.ts";
import { dirStore, r2Store, type Store } from "./noaa-store.ts";

export const MIRRORS = ["https://storage.googleapis.com/ecmwf-open-data", "https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com"];
const HOUR = 3600, RUN_EVERY = 6 * HOUR;
/** Sampai 108 jam: tiga hari penuh setelah hari ini tetap lengkap sampai jalan berikutnya terbit. */
export const STEPS = Array.from({ length: 36 }, (_, i) => (i + 1) * 3);
const KEY = `${MODEL_PREFIX}/ifs.json`;

interface Opts { now?: number; fetcher?: typeof fetch; wait?: (ms: number) => Promise<unknown> }
type Decode = (grib: Uint8Array) => Promise<{ step: number; total: number[] }[]>;

export function fileBase(run: number, step: number): string {
  const s = new Date(run * 1000).toISOString(), day = s.slice(0, 10).replaceAll("-", ""), hh = s.slice(11, 13);
  return `${day}/${hh}z/ifs/0p1/oper/${day}${hh}0000-${step}h-oper-fc-sfc`;
}

/** Ambil dari cermin mana pun yang menjawab. Null hanya bila cermin pertama yang sehat menyatakan berkasnya tidak ada. */
async function grab(path: string, range: string | null, o: Opts): Promise<Response | null> {
  const wait = o.wait ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let last = "";
  for (let i = 0; i < 3; i++) {
    for (const base of MIRRORS) {
      try {
        const res = await (o.fetcher ?? fetch)(`${base}/${path}`, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(60_000) });
        if (res.status === 404) { await res.body?.cancel(); return null; }
        // Jawaban 200 untuk permintaan sebagian berarti seluruh berkas (puluhan MB).
        if (res.status === (range ? 206 : 200)) return res;
        await res.body?.cancel();
        last = `HTTP ${res.status}`;
      } catch (e) {
        last = e instanceof Error ? e.message : String(e);
      }
    }
    await wait(2000 * (i + 1));
  }
  throw new Error(`${path}: ${last}`);
}

/** Jalan model terbaru yang sudah lengkap sampai langkah terakhir, lebih baru dari `after`. */
export async function newestRun(after: number, o: Opts = {}): Promise<number | null> {
  const now = o.now ?? Date.now() / 1000;
  for (let run = Math.floor(now / RUN_EVERY) * RUN_EVERY; run > after && run > now - 48 * HOUR; run -= RUN_EVERY) {
    const res = await grab(`${fileBase(run, STEPS.at(-1)!)}.index`, null, o);
    if (res) { await res.body?.cancel(); return run; }
  }
  return null;
}

async function fetchStep(run: number, step: number, o: Opts): Promise<{ bytes: Uint8Array; published: number }> {
  const base = fileBase(run, step), index = await grab(`${base}.index`, null, o);
  if (!index) throw new Error(`${base}.index tidak ada`);
  const published = Date.parse(index.headers.get("last-modified") ?? "") / 1000;
  const rows = (await index.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { param: string; step: string; _offset: number; _length: number });
  const tp = rows.find((r) => r.param === "tp" && r.step === String(step));
  if (!tp) throw new Error(`${base}: tidak memuat curah hujan`);
  const res = await grab(`${base}.grib2`, `bytes=${tp._offset}-${tp._offset + tp._length - 1}`, o);
  const bytes = res && new Uint8Array(await res.arrayBuffer());
  if (bytes?.length !== tp._length) throw new Error(`${base}.grib2 tidak lengkap`);
  return { bytes, published };
}

export async function run(store: Store, decode: Decode, o: Opts & { check?: boolean } = {}): Promise<{ run: number | null; model?: RainModel }> {
  const stored = await store.get(KEY);
  const old = stored && (JSON.parse(new TextDecoder().decode(stored)) as RainModel);
  // Berkas dengan grid lama diganti walau jalan modelnya sama.
  const before = old && JSON.stringify(old.grid) === JSON.stringify(MODEL_GRID) ? old.run : 0;
  const next = await newestRun(before, o);
  if (next === null || o.check) return { run: next };
  const parts: Awaited<ReturnType<typeof fetchStep>>[] = [];
  for (let i = 0; i < STEPS.length; i += 4) parts.push(...(await Promise.all(STEPS.slice(i, i + 4).map((s) => fetchStep(next, s, o)))));
  const decoded = await decode(Buffer.concat(parts.map((p) => p.bytes)));
  const steps = STEPS.map((s) => {
    const d = decoded.find((x) => x.step === s);
    if (!d) throw new Error(`Langkah ${s} jam hilang setelah dibaca`);
    return { time: next + s * HOUR, total: d.total };
  });
  const published = Math.max(...parts.map((p) => p.published).filter(Number.isFinite), next);
  const model = buildModel(next, published, steps);
  await store.put(KEY, new TextEncoder().encode(JSON.stringify(model)), "application/json");
  return { run: next, model };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dir: { type: "string" }, bucket: { type: "string" }, cek: { type: "boolean" } } });
  const endpoint = process.env.R2_ENDPOINT;
  if (!values.dir === !values.bucket) throw new Error("Pakai salah satu: --dir <folder> atau --bucket <nama>");
  if (values.bucket && !endpoint) throw new Error("R2_ENDPOINT belum diisi");
  const work = await mkdtemp(join(tmpdir(), "ifs-"));
  try {
    const decode: Decode = async (grib) => {
      const file = join(work, "tp.grib2"), g = MODEL_GRID;
      await writeFile(file, grib);
      const { stdout } = await promisify(execFile)(process.env.PYTHON ?? "python3",
        [join(import.meta.dirname, "ifs-decode.py"), file, ...[g.north, g.west, g.step, g.rows, g.cols].map(String)], { maxBuffer: 64 << 20 });
      return JSON.parse(stdout);
    };
    const r = await run(values.dir ? dirStore(values.dir) : r2Store(values.bucket!, endpoint!, work), decode, { check: values.cek });
    if (values.cek && process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `baru=${r.run !== null}\n`);
    console.log(r.run === null ? "Belum ada jalan model yang lebih baru." : `${values.cek ? "Tersedia" : "Selesai"}: jalan ${new Date(r.run * 1000).toISOString()}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
