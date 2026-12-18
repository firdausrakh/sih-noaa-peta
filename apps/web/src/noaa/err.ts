import { areaSignature, cacheKey, idbCache, type SampleCache } from "./cache.ts";
import { BlockReader, Hdf5, HttpRangeReader } from "./hdf5.ts";

/**
 * NOAA Enterprise Rain Rate (RRQPE-INST, blend) langsung dari bucket S3 publik, dibaca dari browser dengan HTTP Range.
 * Hanya laju sesaat (mm/jam) per 10 menit yang ada; akumulasi dihitung di sini dan selalu menyertakan kelengkapan slot.
 */
export const ERR_BUCKET = "https://noaa-enterprise-rainrate-pds.s3.amazonaws.com";
const PREFIX = "BLEND/RainRate-Blend-INST";
export const SLOT_SECONDS = 600;
export const SLOTS_PER_HOUR = 6;
/** Pusat sel pertama (baris 0, kolom 0) dan jarak sel, dari atribut berkas (geospatial_lat_max, geospatial_lon_min, resolusi). */
export const GRID = { latMax: 70, lonMin: -180, step: 0.02, rows: 6501, cols: 18000 } as const;
/** RRQPE: int16, scale_factor 0,1, _FillValue -9990. DQF: int8, bit 1 = mutu buruk, bit 2 = menurun (sudut pandang/lintang), fill -1. */
export const RAIN_SCALE = 0.1;
export const RAIN_FILL = -9990;
/** Batas jumlah hari per permintaan: sekitar 17 MB per hari. */
export const MAX_DAYS = 7;
/** Slot dianggap sah bila sekurangnya bagian ini dari sel area bernilai sah. */
export const MIN_AREA_COVERAGE = 0.8;

export interface ErrSlot { key: string; start: number; variant: number; created: string; etag: string; size: number }
export interface Cell { row: number; col: number }

/** Sel terdekat bagi koordinat; null bila di luar grid (tidak dipaksa ke tepi). */
export function cellOf(lat: number, lon: number): Cell | null {
  const row = Math.round((GRID.latMax - lat) / GRID.step), col = Math.round((lon - GRID.lonMin) / GRID.step);
  return row >= 0 && row < GRID.rows && col >= 0 && col < GRID.cols ? { row, col } : null;
}

/** Awal slot (epoch detik UTC) dari nama berkas; 14 digit pertama saja yang tanggal, sisanya pecahan detik. */
export function slotStart(name: string): { start: number; variant: number; created: string } | null {
  const m = /RRQPE-INST-GLB-(\d)_v\d+r\d+_blend_s(\d{14})\d*_e\d{14}\d*_c(\d{14})\d*\.nc$/.exec(name);
  if (!m) return null;
  const d = m[2]!;
  const start = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(8, 10), +d.slice(10, 12), +d.slice(12, 14)) / 1000;
  return { start, variant: Number(m[1]), created: m[3]! };
}

/** Daftar hasil ListObjectsV2 → berkas bernama dikenal. */
export function parseListing(xml: string): { files: ErrSlot[]; next: string | null } {
  const files: ErrSlot[] = [];
  for (const block of xml.split("<Contents>").slice(1)) {
    const key = /<Key>([^<]+)<\/Key>/.exec(block)?.[1];
    const info = key ? slotStart(key) : null;
    if (!key || !info) continue;
    files.push({ key, ...info, etag: /<ETag>([^<]+)<\/ETag>/.exec(block)?.[1] ?? "", size: Number(/<Size>(\d+)<\/Size>/.exec(block)?.[1] ?? 0) });
  }
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
  return { files, next: truncated ? (/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? null) : null };
}

/** Satu berkas per slot: varian GLB tertinggi, lalu revisi terbaru. */
export function pickBest(files: readonly ErrSlot[]): ErrSlot[] {
  const best = new Map<number, ErrSlot>();
  for (const f of files) {
    const cur = best.get(f.start);
    if (!cur || f.variant > cur.variant || (f.variant === cur.variant && f.created > cur.created)) best.set(f.start, f);
  }
  return [...best.values()].sort((a, b) => a.start - b.start);
}

const dayPrefix = (t: number) => `${PREFIX}/${new Date(t * 1000).toISOString().slice(0, 10).replaceAll("-", "/")}/`;

/** Slot yang awalnya jatuh di [from, to), dari daftar S3 per hari (UTC). */
export async function listSlots(from: number, to: number, opts: { fetcher?: typeof fetch; signal?: AbortSignal } = {}): Promise<ErrSlot[]> {
  const f = opts.fetcher ?? fetch;
  if (!(to > from)) return [];
  if ((to - from) / 86400 > MAX_DAYS + 1e-9) throw new RangeError(`Rentang NOAA ERR maksimum ${MAX_DAYS} hari per unduhan`);
  const all: ErrSlot[] = [];
  for (let t = Math.floor(from / 86400) * 86400; t < to; t += 86400) {
    let token: string | null = null;
    do {
      const url = `${ERR_BUCKET}/?list-type=2&prefix=${encodeURIComponent(dayPrefix(t))}${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`;
      const res = await f(url, { signal: opts.signal });
      if (!res.ok) throw new Error(`Daftar NOAA ERR gagal (HTTP ${res.status})`);
      const page = parseListing(await res.text());
      all.push(...page.files);
      token = page.next;
    } while (token);
  }
  return pickBest(all).filter((s) => s.start >= from && s.start < to);
}

export interface AreaRate { rate: number | null; valid: number; degraded: number; total: number }

/**
 * Laju rata-rata (mm/jam) di atas sel area untuk satu slot. Sel tidak sah: nilai isian, negatif, atau DQF mutu buruk/isian.
 * DQF "menurun" tetap dipakai tetapi dihitung terpisah. Laju null bila cakupan sel sah di bawah MIN_AREA_COVERAGE.
 */
export function areaRate(rr: Int16Array | Int8Array, dq: Int8Array | Int16Array, r0: number, c0: number, width: number, cells: readonly Cell[]): AreaRate {
  let sum = 0, valid = 0, degraded = 0;
  for (const c of cells) {
    const i = (c.row - r0) * width + (c.col - c0);
    const raw = rr[i]!, q = dq[i]!;
    if (raw === RAIN_FILL || raw < 0 || q < 0 || (q & 1) !== 0) continue;
    if ((q & 2) !== 0) degraded++;
    sum += raw * RAIN_SCALE;
    valid++;
  }
  const total = cells.length;
  return { rate: total > 0 && valid / total >= MIN_AREA_COVERAGE ? sum / valid : null, valid, degraded, total };
}

export interface ErrSample extends AreaRate { start: number; variant: number; error?: string }

/** Ambil laju area untuk setiap slot, `concurrency` berkas sekaligus. Kegagalan satu slot hanya menandai slot itu. */
export async function sampleSlots(
  slots: readonly ErrSlot[], cells: readonly Cell[],
  opts: { concurrency?: number; signal?: AbortSignal; onProgress?: (done: number, total: number, bytes: number) => void; fetcher?: typeof fetch; cache?: SampleCache | null } = {},
): Promise<ErrSample[]> {
  if (!cells.length) throw new Error("Tidak ada sel NOAA ERR di area ini");
  const r0 = Math.min(...cells.map((c) => c.row)), r1 = Math.max(...cells.map((c) => c.row)) + 1;
  const c0 = Math.min(...cells.map((c) => c.col)), c1 = Math.max(...cells.map((c) => c.col)) + 1;
  const out: ErrSample[] = new Array(slots.length);
  let next = 0, done = 0, bytes = 0;
  // Slot yang sudah pernah dihitung untuk area ini diambil dari cache; hanya sisanya diunduh.
  const cache = opts.cache === undefined ? idbCache() : opts.cache;
  const sig = areaSignature(cells);
  const hits = cache ? await cache.get(slots.map((s) => cacheKey(sig, s.key))) : new Map<string, ErrSample>();
  const todo: number[] = [];
  slots.forEach((s, i) => { const hit = hits.get(cacheKey(sig, s.key)); if (hit) out[i] = hit; else todo.push(i); });
  done = slots.length - todo.length;
  if (done) opts.onProgress?.(done, slots.length, 0);
  let pending: [string, ErrSample][] = [];
  const flush = async () => { const batch = pending; pending = []; if (cache && batch.length) await cache.put(batch); };
  const worker = async () => {
    for (let t = next++; t < todo.length; t = next++) {
      opts.signal?.throwIfAborted();
      const i = todo[t]!;
      const s = slots[i]!;
      try {
        const http = new HttpRangeReader(`${ERR_BUCKET}/${s.key}`, opts.fetcher);
        const reader = new BlockReader(http);
        const h = await Hdf5.open(reader);
        const [rr, dq] = await Promise.all([h.dataset("RRQPE"), h.dataset("DQF")]);
        if (rr.shape[0] !== GRID.rows || rr.shape[1] !== GRID.cols || rr.elemSize !== 2 || dq.elemSize !== 1) throw new Error("Grid atau tipe data berbeda dari yang diharapkan");
        const [a, b] = await Promise.all([h.readRegion(rr, r0, r1, c0, c1), h.readRegion(dq, r0, r1, c0, c1)]);
        out[i] = { start: s.start, variant: s.variant, ...areaRate(a, b, r0, c0, c1 - c0, cells) };
        bytes += reader.bytes;
        pending.push([cacheKey(sig, s.key), out[i]!]);
        if (pending.length >= 50) void flush();
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        out[i] = { start: s.start, variant: s.variant, rate: null, valid: 0, degraded: 0, total: cells.length, error: e instanceof Error ? e.message : String(e) };
      }
      opts.onProgress?.(++done, slots.length, bytes);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 12, todo.length) }, worker));
  } finally {
    await flush(); // hasil sebagian tetap tersimpan bila unduhan dibatalkan
  }
  const first = out.find((x) => x.error);
  if (first && out.every((x) => x.error)) throw new Error(`Data NOAA ERR gagal dibaca: ${first.error}`);
  return out;
}

export interface HourRain {
  /** Awal jam UTC. */
  t: number;
  /** mm; null bila kurang dari 6 slot sah (tidak diisi nol dan tidak diskalakan). */
  mm: number | null;
  /** Jumlah parsial dari slot sah (null bila dari rangkuman harian), dan banyaknya (0–6). */
  partial: number | null;
  validSlots: number;
  /** Rata-rata bagian sel sah pada slot yang ada. */
  coverage: number;
}

/** Hujan per jam = jumlah 6 slot x (laju / 6). Jam dengan slot kurang dikosongkan. */
export function hourly(samples: readonly Pick<ErrSample, "start" | "rate" | "valid" | "total">[], from: number, hours: number): HourRain[] {
  const byStart = new Map(samples.map((s) => [s.start, s]));
  return Array.from({ length: hours }, (_, i) => {
    const t = from + i * 3600;
    let sum = 0, n = 0, cov = 0;
    for (let k = 0; k < SLOTS_PER_HOUR; k++) {
      const s = byStart.get(t + k * SLOT_SECONDS);
      if (s) cov += s.total ? s.valid / s.total : 0;
      if (s?.rate != null) { sum += s.rate / SLOTS_PER_HOUR; n++; }
    }
    return { t, mm: n === SLOTS_PER_HOUR ? sum : null, partial: sum, validSlots: n, coverage: cov / SLOTS_PER_HOUR };
  });
}

/** Hujan harian hidrologi (hari UTC = 07.00–07.00 WIB); null bila ada jam yang kosong. */
export function daily(h: readonly HourRain[]): { t: number; mm: number | null; hours: number }[] {
  const days = new Map<number, { t: number; mm: number; hours: number; miss: number }>();
  for (const x of h) {
    const t = Math.floor(x.t / 86400) * 86400;
    const d = days.get(t) ?? { t, mm: 0, hours: 0, miss: 0 };
    if (x.mm == null) d.miss++; else { d.mm += x.mm; d.hours++; }
    days.set(t, d);
  }
  return [...days.values()].map((d) => ({ t: d.t, mm: d.miss === 0 ? d.mm : null, hours: d.hours }));
}
