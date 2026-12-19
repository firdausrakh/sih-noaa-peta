/**
 * Catatan prakiraan hujan per jam untuk dinilai terhadap alat ukur hujan: satu berkas JSON ber-gzip per hari UTC di R2,
 * ditulis pekerjaan penggambar frame (scripts/noaa-peta.ts) dan dibaca scripts/prakiraan-nilai.ts.
 */
import { BOX, dayPath, type Box } from "./daily.ts";
import { FRAME_COLS, FRAME_ORIGIN } from "./frames.ts";

export const LOG_PREFIX = "noaa-err/prakiraan/v1";
export const LOG_FORMAT = 1;
export const LOG_HOURS = 3;

/** Semua angka bulat dalam 0,01 mm, urut baris lalu kolom pada BOX, tanpa koreksi dari Pengelolaan. */
export interface LogEntry {
  /** Waktu data satelit terakhir yang dipakai (tepat jam), epoch detik. */
  t: number;
  /** Waktu prakiraan dihitung; jauh setelah `t` berarti dihitung ulang dari arsip. */
  dibuat: number;
  /** Versi cara menghitung (NOWCAST_VERSION). */
  versi: number;
  /** Pembanding: hujan satu jam bila laju terakhir bertahan. */
  diam: number[];
  /** Jumlah hujan tiap jam ke-1 sampai ke-3 setelah `t`. */
  jam: number[][];
}
export interface LogDay { format: number; box: Box; catatan: LogEntry[] }

export const logKey = (t: number) => `${LOG_PREFIX}/${dayPath(new Date(t * 1000).toISOString().slice(0, 10), "json")}.gz`;

/** Potong frame peta menjadi kotak wilayah kerja. */
function crop(value: (i: number) => number): number[] {
  const out = new Array<number>(BOX.rows * BOX.cols);
  for (let y = 0; y < BOX.rows; y++) for (let x = 0; x < BOX.cols; x++) {
    out[y * BOX.cols + x] = Math.round(value((BOX.row0 - FRAME_ORIGIN.row + y) * FRAME_COLS + BOX.col0 - FRAME_ORIGIN.col + x));
  }
  return out;
}

/** `last` = frame dasar, `steps` = 18 langkah prakiraan; keduanya laju mentah 0,1 mm/jam. */
export function logEntry(t: number, last: ArrayLike<number>, steps: readonly ArrayLike<number>[], versi: number, dibuat: number): LogEntry {
  return {
    t, dibuat, versi,
    diam: crop((i) => last[i]! * 10),
    // Enam laju 0,1 mm/jam selama 1/6 jam: jumlah/60 mm.
    jam: Array.from({ length: LOG_HOURS }, (_, h) => crop((i) => (steps.slice(h * 6, h * 6 + 6).reduce((s, g) => s + g[i]!, 0) * 5) / 3)),
  };
}

const pipe = async (bytes: Uint8Array, t: CompressionStream | DecompressionStream) =>
  new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(t)).arrayBuffer());

export async function readLog(gz: Uint8Array): Promise<LogDay> {
  const day = JSON.parse(new TextDecoder().decode(await pipe(gz, new DecompressionStream("gzip")))) as LogDay;
  if (day.format !== LOG_FORMAT) throw new Error("Format catatan prakiraan tidak dikenali");
  return day;
}

/** Tambahkan (atau ganti) catatan satu jam pada berkas harinya. */
export async function appendLog(gz: Uint8Array | null, entry: LogEntry): Promise<Uint8Array> {
  const old = gz ? (await readLog(gz)).catatan : [];
  const day: LogDay = { format: LOG_FORMAT, box: BOX, catatan: [...old.filter((e) => e.t !== entry.t), entry].sort((a, b) => a.t - b.t) };
  return pipe(new TextEncoder().encode(JSON.stringify(day)), new CompressionStream("gzip"));
}
