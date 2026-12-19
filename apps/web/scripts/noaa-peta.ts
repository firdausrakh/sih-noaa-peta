/**
 * Gambar frame hujan NOAA ERR untuk peta. Tanpa dependensi (Node 24+ menjalankan TypeScript langsung).
 *
 *   node apps/web/scripts/noaa-peta.ts --dir <folder>        tulis ke folder lokal (uji)
 *   node apps/web/scripts/noaa-peta.ts --bucket <nama R2>    tulis ke R2 lewat AWS CLI (perlu R2_ENDPOINT dan AWS_*)
 *
 * Frame yang sudah ada dari berkas NOAA yang sama tidak digambar ulang. Frame bolong dilewati dan dicoba lagi
 * pada jalan berikutnya (NOAA dapat menerbitkan varian yang lebih lengkap).
 *
 * Dari frame satu jam terakhir dihitung juga prakiraan 3 jam ke depan (src/noaa/nowcast.ts). Kegagalannya tidak
 * menghalangi frame pengamatan. Prakiraan yang berdasar data tepat jam juga dicatat untuk dinilai terhadap alat ukur
 * hujan (src/noaa/nowcastLog.ts).
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { FRAME_COLS, FRAME_ROWS, encodeFrame, latestSlots, PETA_HOURS, PETA_PREFIX, readFrame, type PetaManifest } from "../src/noaa/frames.ts";
import { DAS_CELLS } from "../src/noaa/dasCells.ts";
import { SLOT_SECONDS, type ErrSlot } from "../src/noaa/err.ts";
import { dasRates, nowcast, NOWCAST_STEPS, NOWCAST_VERSION, type RateFrame } from "../src/noaa/nowcast.ts";
import { appendLog, logEntry, logKey } from "../src/noaa/nowcastLog.ts";
import { encodePng } from "./png.ts";
import { dirStore, r2Store, type Store } from "./noaa-store.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
/** Frame yang dipakai menghitung gerak: satu jam terakhir. */
const MOTION_SECONDS = 6 * SLOT_SECONDS;
const fileOf = (slot: ErrSlot) => `${slot.start}-${sha(slot.key)}.png`;

export async function run(store: Store, opts: { now?: number; fetcher?: typeof fetch; log?: (s: string) => void } = {}) {
  const log = opts.log ?? console.log;
  const manifestKey = `${PETA_PREFIX}/manifest.json`;
  const stored = await store.get(manifestKey);
  const old = stored ? (JSON.parse(new TextDecoder().decode(stored)) as PetaManifest) : { frames: [] };
  const slots = await latestSlots(PETA_HOURS, opts);
  if (!slots.length) throw new Error("Daftar berkas NOAA ERR kosong");
  const before = new Map(old.frames.map((f) => [f.t, f]));
  const grids = new Map<string, Int16Array>();
  const frames: PetaManifest["frames"] = [];
  const failed: string[] = [];
  let drawn = 0;
  for (const slot of slots) {
    const file = fileOf(slot), previous = before.get(slot.start);
    if (previous?.file === file && previous.das?.length === DAS_CELLS.length) { frames.push(previous); continue; }
    try {
      const grid = await readFrame(slot, opts);
      if (grid) {
        await store.put(`${PETA_PREFIX}/${file}`, encodePng(FRAME_COLS, FRAME_ROWS, encodeFrame(grid)), "image/png");
        frames.push({ t: slot.start, file, das: dasRates(grid, FRAME_COLS) });
        grids.set(file, grid);
        drawn++;
        continue;
      }
      log(`${new Date(slot.start * 1000).toISOString()}: data tidak lengkap, dilewati`);
    } catch (e) {
      failed.push(`${new Date(slot.start * 1000).toISOString()}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (previous) frames.push(previous);
  }
  let prakiraan: PetaManifest["prakiraan"];
  try {
    prakiraan = await forecast();
  } catch (e) {
    failed.push(`Prakiraan: ${e instanceof Error ? e.message : String(e)}`);
  }
  let catat = old.catat;
  try {
    catat = await record();
  } catch (e) {
    failed.push(`Catatan prakiraan: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Urutan penting: gambar dulu, lalu manifest, baru gambar lama dihapus.
  await store.put(manifestKey, new TextEncoder().encode(JSON.stringify({ frames, ...(prakiraan && { prakiraan }), ...(catat && { catat }) } satisfies PetaManifest)), "application/json");
  const kept = new Set([...frames, ...(prakiraan?.frames ?? [])].map((f) => f.file).concat(prakiraan?.lama ?? []));
  const stale = [...old.frames, ...(old.prakiraan?.frames ?? [])].map((f) => f.file).concat(old.prakiraan?.lama ?? []);
  for (const file of stale) if (!kept.has(file)) await store.del(`${PETA_PREFIX}/${file}`);
  return { drawn, total: frames.length, forecast: prakiraan?.frames.length ?? 0, catat, failed };

  /** Grid satu jam sampai `end`, dari frame yang baru digambar atau dibaca ulang. */
  async function history(end: number): Promise<RateFrame[]> {
    const out: RateFrame[] = [];
    for (const f of frames.filter((x) => x.t <= end && x.t >= end - MOTION_SECONDS)) {
      const slot = slots.find((s) => s.start === f.t);
      // Frame lama yang dipertahankan karena berkas barunya gagal dibaca tidak punya grid.
      if (!slot || fileOf(slot) !== f.file) continue;
      const grid = grids.get(f.file) ?? (await readFrame(slot, opts));
      if (!grid) continue;
      grids.set(f.file, grid);
      out.push({ t: f.t, grid });
    }
    return out.at(-1)?.t === end ? out : [];
  }

  /** Catat prakiraan dari data tepat jam yang terakhir, sekali per jam; yang gagal dicoba lagi pada jalan berikutnya. */
  async function record(): Promise<number | undefined> {
    const last = frames.at(-1);
    const hour = last && Math.floor(last.t / 3600) * 3600;
    if (!hour || old.catat === hour) return old.catat;
    const past = await history(hour);
    const steps = past.length ? nowcast(past, FRAME_COLS, FRAME_ROWS) : null;
    if (!steps) return old.catat;
    const key = logKey(hour);
    const entry = logEntry(hour, past.at(-1)!.grid, steps, NOWCAST_VERSION, Math.round(opts.now ?? Date.now() / 1000));
    await store.put(key, await appendLog(await store.get(key), entry), "application/gzip");
    return hour;
  }

  async function forecast(): Promise<PetaManifest["prakiraan"]> {
    const last = frames.at(-1);
    if (!last) return undefined;
    const recent = frames.filter((f) => f.t >= last.t - MOTION_SECONDS);
    const id = sha(`${NOWCAST_VERSION}:${recent.map((f) => f.file).join()}`);
    const name = (step: number) => `${last.t + step * SLOT_SECONDS}-${id}.png`;
    if (old.prakiraan?.t === last.t && old.prakiraan.frames[0]?.file === name(1)) return old.prakiraan;
    const past = await history(last.t);
    const steps = past.length ? nowcast(past, FRAME_COLS, FRAME_ROWS) : null;
    if (!steps) return undefined;
    const out: PetaManifest["frames"] = [];
    for (let i = 0; i < NOWCAST_STEPS; i++) {
      const file = name(i + 1);
      await store.put(`${PETA_PREFIX}/${file}`, encodePng(FRAME_COLS, FRAME_ROWS, encodeFrame(steps[i]!)), "image/png");
      out.push({ t: last.t + (i + 1) * SLOT_SECONDS, file, das: dasRates(steps[i]!, FRAME_COLS) });
    }
    return { t: last.t, das: DAS_CELLS.map((d) => d.name), frames: out, lama: old.prakiraan?.frames.map((f) => f.file) ?? [] };
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dir: { type: "string" }, bucket: { type: "string" } } });
  const endpoint = process.env.R2_ENDPOINT;
  if (!values.dir === !values.bucket) throw new Error("Pakai salah satu: --dir <folder> atau --bucket <nama>");
  if (values.bucket && !endpoint) throw new Error("R2_ENDPOINT belum diisi");
  const work = values.bucket ? await mkdtemp(join(tmpdir(), "noaa-")) : null;
  try {
    const r = await run(values.dir ? dirStore(values.dir) : r2Store(values.bucket!, endpoint!, work!));
    console.log(`Selesai: ${r.drawn} frame digambar, ${r.total} tersedia, ${r.forecast} prakiraan, ${r.failed.length} gagal.`);
    if (r.failed.length) { console.error(r.failed.join("\n")); process.exitCode = 1; }
  } finally {
    if (work) await rm(work, { recursive: true, force: true });
  }
}
