/**
 * Hujan per langkah NOAA GFS (3 jam), ECMWF AIFS, dan NOAA AIGFS (6 jam) sampai 48 jam, untuk laporan Hujan 3 jam. IFS sudah ada di
 * ifs.json. Node 24+, dan Python dengan eccodes (variabel PYTHON).
 *
 *   node apps/web/scripts/prakiraan-langkah.ts --dir <folder> | --bucket <nama R2> [--cek]
 *
 * Hasilnya langkah-<model>.json, sebentuk dengan ifs.json. Model yang gagal dilewati dan dicoba lagi pada jalan berikutnya.
 */
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildModel, MODEL_GRID, stepsKey, type RainModel } from "../src/noaa/rainModel.ts";
import { dirStore, r2Store, type Store } from "./noaa-store.ts";
import { fetchTotals, newestRunOf, SOURCES } from "./prakiraan-gabungan.ts";
import { pythonDecode, type Decode, type Opts } from "./prakiraan-model.ts";

const HOUR = 3600;
/** Laporan membaca sampai 18 jam ke depan; sisanya cadangan bila jalan berikutnya terlambat. */
const REACH = 48;
export const STEP_HOURS = { gfs: 3, aifs: 6, aigfs: 6 } as const;

/** `written` = model yang punya jalan baru (dengan `check`: yang tersedia). */
export async function run(store: Store, decode: Decode, opts: Opts & { check?: boolean } = {}): Promise<{ written: string[]; failed: string[] }> {
  const o = { timeout: 15_000, ...opts }, now = o.now ?? Date.now() / 1000, written: string[] = [], failed: string[] = [];
  for (const s of SOURCES) {
    try {
      const stored = await store.get(stepsKey(s.name)), old = stored && (JSON.parse(new TextDecoder().decode(stored)) as RainModel);
      const next = await newestRunOf(s, (r) => r + REACH * HOUR, now, o);
      if (next === null || (old && JSON.stringify(old.grid) === JSON.stringify(MODEL_GRID) && old.run >= next)) continue;
      if (!o.check) {
        const every = STEP_HOURS[s.name], steps = Array.from({ length: REACH / every }, (_, i) => (i + 1) * every);
        const { published, total } = await fetchTotals(s, next, steps, decode, o);
        await store.put(stepsKey(s.name), new TextEncoder().encode(JSON.stringify(buildModel(next, published, steps.map((h) => ({ time: next + h * HOUR, total: total(h) }))))), "application/json");
      }
      written.push(`${s.name} ${new Date(next * 1000).toISOString().slice(0, 13)}`);
    } catch (e) { failed.push(`${s.name}: ${e instanceof Error ? e.message : e}`); }
  }
  return { written, failed };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dir: { type: "string" }, bucket: { type: "string" }, cek: { type: "boolean" } } });
  const endpoint = process.env.R2_ENDPOINT;
  if (!values.dir === !values.bucket) throw new Error("Pakai salah satu: --dir <folder> atau --bucket <nama>");
  if (values.bucket && !endpoint) throw new Error("R2_ENDPOINT belum diisi");
  const work = await mkdtemp(join(tmpdir(), "langkah-"));
  try {
    const r = await run(values.dir ? dirStore(values.dir) : r2Store(values.bucket!, endpoint!, work), pythonDecode(work), { check: values.cek });
    if (values.cek && process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `baru=${r.written.length > 0}\n`);
    for (const f of r.failed) console.log(`::warning::Dilewati, ${f}`);
    console.log(r.written.length ? `${values.cek ? "Tersedia" : "Selesai"}: ${r.written.join(", ")}` : "Belum ada jalan model yang lebih baru.");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
