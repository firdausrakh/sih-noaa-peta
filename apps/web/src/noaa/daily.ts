/**
 * Rangkuman NOAA ERR per jam untuk wilayah kerja: satu berkas kecil per hari UTC (07.00–07.00 WIB).
 * Dipakai dua pihak, pekerjaan terjadwal (apps/web/scripts/noaa-daily.ts, Node) dan peramban, jadi hanya
 * memakai API yang ada di keduanya. Rancangan: docs/data-processing/noaa-err-rangkuman-per-jam.md.
 */
import { cellOf, MIN_AREA_COVERAGE, RAIN_FILL, SLOTS_PER_HOUR, type Cell, type HourRain } from "./err.ts";

export const FORMAT_VERSION = 1;
/** Naikkan bila aturan hitung berubah; pekerjaan lalu menghitung ulang dan peramban menolak rangkuman lama. */
export const RULE_VERSION = 1;
export const PREFIX = "noaa-err/v1";
export const EMPTY = 0xffff;
const DEGRADED = 0x80;
const HEADER = 18;

/** Wilayah kerja [108,947 s.d. 110,903 BT, -8,206 s.d. -7,167] ditambah 0,1° supaya DTA di tepi tidak terpotong. */
export const BOX = (() => {
  const nw = cellOf(-7.167 + 0.1, 108.947 - 0.1)!, se = cellOf(-8.206 - 0.1, 110.903 + 0.1)!;
  return { row0: nw.row, col0: nw.col, rows: se.row - nw.row + 1, cols: se.col - nw.col + 1 };
})();
export type Box = typeof BOX;

export interface DayGrid {
  box: Box;
  /** Akhir jam terakhir yang sudah lewat 48 jam (tidak dibaca ulang lagi), epoch detik; 0 bila belum ada. */
  final: number;
  /** [jam][baris][kolom], 0,01 mm; EMPTY bila slot sah kurang dari 6. */
  rain: Uint16Array;
  /** bit 0–2 jumlah slot sah (0–6), bit 7 ada slot bermutu menurun. */
  status: Uint8Array;
}

export interface Manifest {
  format: number;
  aturan: number;
  box: Box;
  dibuat: number;
  /** Per hari UTC "YYYY-MM-DD": tanda isi berkas, dan jam yang sudah dihitung (bit 0 = jam 00 UTC). */
  hari: Record<string, { h: string; jam: number }>;
}

export const dayName = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
export const dayPath = (day: string, ext: "bin" | "json" = "bin") => `${day.replaceAll("-", "/")}.${ext}`;

export function emptyDay(box: Box = BOX): DayGrid {
  const n = 24 * box.rows * box.cols;
  return { box, final: 0, rain: new Uint16Array(n).fill(EMPTY), status: new Uint8Array(n) };
}

/** Jendela mentah satu slot di atas kotak (RRQPE dan DQF); null bila NOAA tidak menerbitkan slot itu. */
export type SlotGrid = { rr: Int16Array | Int8Array; dq: Int8Array | Int16Array } | null;

/** Isi satu jam dari 6 slot, sel demi sel, dengan aturan mutu yang sama dengan areaRate. */
export function fillHour(day: DayGrid, hour: number, slots: readonly SlotGrid[]): void {
  const size = day.box.rows * day.box.cols, base = hour * size;
  for (let i = 0; i < size; i++) {
    let sum = 0, n = 0, degraded = 0;
    for (const s of slots) {
      if (!s) continue;
      const raw = s.rr[i]!, q = s.dq[i]!;
      if (raw === RAIN_FILL || raw < 0 || q < 0 || (q & 1) !== 0) continue;
      sum += raw;
      n++;
      if ((q & 2) !== 0) degraded = DEGRADED;
    }
    // raw berskala 0,1 mm/jam dan tiap slot 1/6 jam: mm = sum/60, jadi dalam 0,01 mm = sum*5/3.
    day.rain[base + i] = n === SLOTS_PER_HOUR ? Math.min(EMPTY - 1, Math.round((sum * 5) / 3)) : EMPTY;
    day.status[base + i] = n | degraded;
  }
}

const pipe = async (bytes: Uint8Array, t: CompressionStream | DecompressionStream) =>
  new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(t)).arrayBuffer());

export async function encodeDay(day: DayGrid): Promise<Uint8Array> {
  const n = day.rain.length;
  const out = new Uint8Array(HEADER + n * 3);
  const v = new DataView(out.buffer);
  out.set([0x4e, 0x45, 0x52, 0x48, FORMAT_VERSION, 24]); // "NERH"
  [day.box.rows, day.box.cols, day.box.row0, day.box.col0].forEach((x, i) => v.setUint16(6 + i * 2, x, true));
  v.setUint32(14, day.final, true);
  for (let i = 0; i < n; i++) v.setUint16(HEADER + i * 2, day.rain[i]!, true);
  out.set(day.status, HEADER + n * 2);
  return pipe(out, new CompressionStream("gzip"));
}

export async function decodeDay(gz: Uint8Array): Promise<DayGrid> {
  const b = await pipe(gz, new DecompressionStream("gzip"));
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < HEADER || String.fromCharCode(...b.subarray(0, 4)) !== "NERH" || b[4] !== FORMAT_VERSION || b[5] !== 24) throw new Error("Berkas harian NOAA ERR tidak dikenali");
  const box = { rows: v.getUint16(6, true), cols: v.getUint16(8, true), row0: v.getUint16(10, true), col0: v.getUint16(12, true) };
  const n = 24 * box.rows * box.cols;
  if (b.length !== HEADER + n * 3) throw new Error("Berkas harian NOAA ERR terpotong");
  const rain = new Uint16Array(n);
  for (let i = 0; i < n; i++) rain[i] = v.getUint16(HEADER + i * 2, true);
  return { box, final: v.getUint32(14, true), rain, status: b.slice(HEADER + n * 2) };
}

export const sameBox = (a: Box, b: Box) => a.row0 === b.row0 && a.col0 === b.col0 && a.rows === b.rows && a.cols === b.cols;
export const inBox = (cells: readonly Cell[], box: Box) =>
  cells.every((c) => c.row >= box.row0 && c.row < box.row0 + box.rows && c.col >= box.col0 && c.col < box.col0 + box.cols);

/**
 * Hujan area satu jam dari berkas harian: rata-rata sel yang lengkap, kosong bila sel lengkap di bawah 80%.
 * Bedanya dari jalur langsung (cakupan dinilai per slot) ada di bagian 6 rancangan. Jumlah sementara tidak disimpan.
 */
export function areaHour(day: DayGrid, hour: number, t: number, cells: readonly Cell[]): HourRain {
  const { box } = day, base = hour * box.rows * box.cols;
  let sum = 0, full = 0, slots = 0;
  for (const c of cells) {
    const i = base + (c.row - box.row0) * box.cols + (c.col - box.col0);
    slots += day.status[i]! & 7;
    if (day.rain[i] !== EMPTY) { sum += day.rain[i]! / 100; full++; }
  }
  const coverage = cells.length ? slots / (cells.length * SLOTS_PER_HOUR) : 0;
  const mm = cells.length && full / cells.length >= MIN_AREA_COVERAGE ? sum / full : null;
  return { t, mm, partial: null, validSlots: mm == null ? Math.min(SLOTS_PER_HOUR - 1, Math.floor(coverage * SLOTS_PER_HOUR)) : SLOTS_PER_HOUR, coverage };
}
