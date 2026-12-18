/**
 * Gambar frame hujan NOAA ERR untuk peta. Tanpa dependensi (Node 24+ menjalankan TypeScript langsung).
 *
 *   node apps/web/scripts/noaa-peta.ts --dir <folder>        tulis ke folder lokal (uji)
 *   node apps/web/scripts/noaa-peta.ts --bucket <nama R2>    tulis ke R2 lewat AWS CLI (perlu R2_ENDPOINT dan AWS_*)
 *
 * Frame yang sudah ada dari berkas NOAA yang sama tidak digambar ulang. Frame bolong dilewati dan dicoba lagi
 * pada jalan berikutnya (NOAA dapat menerbitkan varian yang lebih lengkap).
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { mmhColor } from "../src/noaa/colors.ts";
import type { ErrSlot } from "../src/noaa/err.ts";
import { FRAME_COLS, FRAME_ROWS, latestSlots, paintFrame, PETA_HOURS, PETA_PREFIX, readFrame, type PetaManifest } from "../src/noaa/frames.ts";
import { encodePng } from "./png.ts";
import { dirStore, r2Store, type Store } from "./noaa-store.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
const fileOf = (slot: ErrSlot) => `${slot.start}-${sha(slot.key)}.png`;

export async function run(store: Store, opts: { now?: number; fetcher?: typeof fetch; log?: (s: string) => void } = {}) {
  const log = opts.log ?? console.log;
  const manifestKey = `${PETA_PREFIX}/manifest.json`;
  const stored = await store.get(manifestKey);
  const old = stored ? (JSON.parse(new TextDecoder().decode(stored)) as PetaManifest) : { frames: [] };
  const slots = await latestSlots(PETA_HOURS, opts);
  if (!slots.length) throw new Error("Daftar berkas NOAA ERR kosong");
  const before = new Map(old.frames.map((f) => [f.t, f.file]));
  const frames: PetaManifest["frames"] = [];
  const failed: string[] = [];
  let drawn = 0;
  for (const slot of slots) {
    const file = fileOf(slot), previous = before.get(slot.start);
    if (previous === file) { frames.push({ t: slot.start, file }); continue; }
    try {
      const grid = await readFrame(slot, opts);
      if (grid) {
        await store.put(`${PETA_PREFIX}/${file}`, encodePng(FRAME_COLS, FRAME_ROWS, paintFrame(grid, mmhColor)), "image/png");
        frames.push({ t: slot.start, file });
        drawn++;
        continue;
      }
      log(`${new Date(slot.start * 1000).toISOString()}: data tidak lengkap, dilewati`);
    } catch (e) {
      failed.push(`${new Date(slot.start * 1000).toISOString()}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (previous) frames.push({ t: slot.start, file: previous });
  }
  // Urutan penting: gambar dulu, lalu manifest, baru gambar lama dihapus.
  await store.put(manifestKey, new TextEncoder().encode(JSON.stringify({ frames } satisfies PetaManifest)), "application/json");
  const kept = new Set(frames.map((f) => f.file));
  for (const f of old.frames) if (!kept.has(f.file)) await store.del(`${PETA_PREFIX}/${f.file}`);
  return { drawn, total: frames.length, failed };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dir: { type: "string" }, bucket: { type: "string" } } });
  const endpoint = process.env.R2_ENDPOINT;
  if (!values.dir === !values.bucket) throw new Error("Pakai salah satu: --dir <folder> atau --bucket <nama>");
  if (values.bucket && !endpoint) throw new Error("R2_ENDPOINT belum diisi");
  const work = values.bucket ? await mkdtemp(join(tmpdir(), "noaa-")) : null;
  try {
    const r = await run(values.dir ? dirStore(values.dir) : r2Store(values.bucket!, endpoint!, work!));
    console.log(`Selesai: ${r.drawn} frame digambar, ${r.total} tersedia, ${r.failed.length} gagal.`);
    if (r.failed.length) { console.error(r.failed.join("\n")); process.exitCode = 1; }
  } finally {
    if (work) await rm(work, { recursive: true, force: true });
  }
}
