/**
 * Cache hasil NOAA ERR di browser (IndexedDB). Nama berkas NOAA memuat waktu revisi, jadi isi satu berkas tidak berubah:
 * hasil per slot untuk satu area cukup dihitung sekali. Kunci memuat versi aturan hitung dan tanda area.
 * Semua galat penyimpanan (mode privat, kuota, IndexedDB tidak ada) diabaikan: cache hanya mempercepat, bukan syarat.
 */
import type { Cell, ErrSample } from "./err.ts";

export interface SampleCache {
  get(keys: readonly string[]): Promise<Map<string, ErrSample>>;
  put(entries: readonly [string, ErrSample][]): Promise<void>;
}

/** Naikkan bila aturan hitung (areaRate, DQF, cakupan) berubah, agar hasil lama tidak terpakai. */
export const CACHE_VERSION = 1;

const DB = "sih-noaa-err", STORE = "samples";

/** Tanda area: kotak jendela dan isi sel (FNV-1a), supaya area berbeda tidak berbagi hasil. */
export function areaSignature(cells: readonly Cell[]): string {
  let h = 0x811c9dc5;
  for (const c of cells) {
    h = Math.imul(h ^ c.row, 16777619) >>> 0;
    h = Math.imul(h ^ c.col, 16777619) >>> 0;
  }
  return `v${CACHE_VERSION}.${cells.length}.${h.toString(36)}`;
}

export const cacheKey = (sig: string, slotKey: string) => `${sig}|${slotKey}`;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function idbCache(): SampleCache | null {
  if (typeof indexedDB === "undefined") return null;
  let db: Promise<IDBDatabase> | null = null;
  const get = () => (db ??= open());
  return {
    async get(keys) {
      const out = new Map<string, ErrSample>();
      try {
        const store = (await get()).transaction(STORE, "readonly").objectStore(STORE);
        await Promise.all(keys.map((k) => new Promise<void>((res) => {
          const r = store.get(k);
          r.onsuccess = () => { if (r.result) out.set(k, r.result as ErrSample); res(); };
          r.onerror = () => res();
        })));
      } catch { /* cache tidak tersedia */ }
      return out;
    },
    async put(entries) {
      if (!entries.length) return;
      try {
        const tx = (await get()).transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        for (const [k, v] of entries) store.put(v, k);
        await new Promise<void>((res) => { tx.oncomplete = () => res(); tx.onerror = () => res(); tx.onabort = () => res(); });
      } catch { /* kuota penuh atau mode privat */ }
    },
  };
}
