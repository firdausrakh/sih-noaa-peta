/**
 * Pembaca HDF5 minimal untuk berkas NOAA Enterprise Rain Rate (NetCDF4), memakai HTTP Range.
 * Hanya mendukung yang terbukti diperlukan: superblock v0/v2/v3, object header v1/v2, tautan padat (fractal heap + B-tree v2),
 * layout chunk v3 (B-tree v1), filter deflate dan shuffle, tipe bilangan bulat. Selain itu ditolak dengan galat yang jelas.
 */

export interface RangeReader {
  read(offset: number, length: number): Promise<Uint8Array>;
  /** Baca tepat tanpa pembulatan blok (muatan chunk besar); bila tidak ada, dipakai read. */
  readDirect?(offset: number, length: number): Promise<Uint8Array>;
}

/** Pembungkus dengan blok tetap agar permintaan kecil digabung; mencatat jumlah permintaan dan byte untuk anggaran. */
export class BlockReader implements RangeReader {
  requests = 0;
  bytes = 0;
  private blocks = new Map<number, Uint8Array>();
  private inner: RangeReader;
  private blockSize: number;
  // Tanpa "parameter property": berkas ini juga dijalankan Node apa adanya (scripts/noaa-daily.ts).
  constructor(inner: RangeReader, blockSize = 32 * 1024) {
    this.inner = inner;
    this.blockSize = blockSize;
  }
  async readDirect(offset: number, length: number): Promise<Uint8Array> {
    const got = await this.inner.read(offset, length);
    this.requests++;
    this.bytes += got.length;
    return got;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    const first = Math.floor(offset / this.blockSize), last = Math.floor((offset + length - 1) / this.blockSize);
    let i = first;
    while (i <= last) {
      if (this.blocks.has(i)) { i++; continue; }
      let j = i;
      while (j + 1 <= last && !this.blocks.has(j + 1)) j++;
      const got = await this.inner.read(i * this.blockSize, (j - i + 1) * this.blockSize);
      this.requests++;
      this.bytes += got.length;
      for (let k = i; k <= j; k++) this.blocks.set(k, got.subarray((k - i) * this.blockSize, (k - i + 1) * this.blockSize));
      i = j + 1;
    }
    const out = new Uint8Array(length);
    for (let k = first; k <= last; k++) {
      const blk = this.blocks.get(k)!;
      const bStart = k * this.blockSize;
      const from = Math.max(offset, bStart), to = Math.min(offset + length, bStart + blk.length);
      if (to > from) out.set(blk.subarray(from - bStart, to - bStart), from - offset);
    }
    return out;
  }
}

/** Pembaca HTTP Range; menolak jawaban selain 206 (jangan memuat seluruh berkas), dan mengikat ke ETag bila diketahui. */
export class HttpRangeReader implements RangeReader {
  etag: string | null = null;
  size: number | null = null;
  private url: string;
  private fetcher: typeof fetch;
  constructor(url: string, fetcher: typeof fetch = fetch) {
    this.url = url;
    this.fetcher = fetcher;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    const headers: Record<string, string> = { Range: `bytes=${offset}-${offset + length - 1}` };
    if (this.etag) headers["If-Match"] = this.etag;
    const doFetch = this.fetcher;
    const res = await doFetch(this.url, { headers });
    if (res.status === 416) return new Uint8Array(0);
    if (res.status !== 206) { await res.body?.cancel(); throw new Error(`Range ditolak server (HTTP ${res.status})`); }
    const et = res.headers.get("ETag");
    if (et) this.etag ??= et;
    const total = /\/(\d+)$/.exec(res.headers.get("Content-Range") ?? "");
    if (total) this.size = Number(total[1]);
    return new Uint8Array(await res.arrayBuffer());
  }
}

const UNDEF = 0xffffffffffffffffn;
const big = (v: DataView, o: number, size: number) => size === 8 ? v.getBigUint64(o, true) : BigInt(v.getUint32(o, true));
const num = (v: DataView, o: number, size = 8) => { const x = big(v, o, size); if (x === UNDEF || x === 0xffffffffn) return -1; if (x > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Alamat HDF5 terlalu besar"); return Number(x); };
const uint = (b: Uint8Array, o: number, n: number) => { let x = 0; for (let i = n - 1; i >= 0; i--) x = x * 256 + b[o + i]!; return x; };
const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));
const unsupported = (what: string): never => { throw new Error(`HDF5 tidak didukung: ${what}`); };

interface Msg { type: number; data: Uint8Array }
export interface Dataset {
  name: string;
  shape: number[];
  chunk: number[];
  elemSize: number;
  signed: boolean;
  btree: number;
  filters: { id: number; params: number[] }[];
  fill: number | null;
}

export class Hdf5 {
  private offSize = 8;
  private rootHeader = 0;
  private r: RangeReader;
  constructor(r: RangeReader) {
    this.r = r;
  }

  static async open(r: RangeReader): Promise<Hdf5> {
    const h = new Hdf5(r);
    await h.superblock();
    return h;
  }

  private async superblock() {
    const b = await this.r.read(0, 96);
    if (ascii(b, 1, 3) !== "HDF" || b[0] !== 0x89) throw new Error("Bukan berkas HDF5");
    const v = dv(b), ver = b[8]!;
    if (ver === 0 || ver === 1) {
      this.offSize = b[13]!;
      if (this.offSize !== 8 || b[14] !== 8) unsupported("ukuran alamat selain 8 byte");
      const o = ver === 0 ? 24 : 28;
      if (num(v, o) !== 0) unsupported("base address bukan 0");
      this.rootHeader = num(v, o + 40);
    } else if (ver === 2 || ver === 3) {
      this.offSize = b[9]!;
      if (this.offSize !== 8 || b[10] !== 8) unsupported("ukuran alamat selain 8 byte");
      if (num(v, 12) !== 0) unsupported("base address bukan 0");
      this.rootHeader = num(v, 36);
    } else unsupported(`superblock v${ver}`);
  }

  /** Semua pesan object header (v1 atau v2), termasuk blok lanjutan. */
  private async messages(addr: number): Promise<Msg[]> {
    const head = await this.r.read(addr, 64);
    const out: Msg[] = [];
    if (ascii(head, 0, 4) === "OHDR") {
      const flags = head[5]!;
      let p = 6;
      if (flags & 0x20) p += 16;
      if (flags & 0x10) p += 4;
      const szBytes = 1 << (flags & 3);
      const size0 = uint(head, p, szBytes);
      p += szBytes;
      const track = (flags & 0x04) !== 0;
      const chunks: { start: number; len: number }[] = [{ start: addr + p, len: size0 }];
      for (let c = 0; c < chunks.length; c++) {
        const { start, len } = chunks[c]!;
        const blk = await this.r.read(start, len);
        let q = 0;
        const hdr = 4 + (track ? 2 : 0);
        while (q + hdr <= len) {
          const type = blk[q]!, size = uint(blk, q + 1, 2);
          const data = blk.subarray(q + hdr, q + hdr + size);
          if (type === 0x10) {
            const d = dv(data);
            chunks.push({ start: num(d, 0) + 4, len: num(d, 8) - 8 });
          } else if (type !== 0) out.push({ type, data });
          q += hdr + size;
        }
      }
    } else {
      if (head[0] !== 1) unsupported(`object header v${head[0]}`);
      const total = uint(head, 2, 2), size0 = uint(head, 8, 4);
      const chunks: { start: number; len: number }[] = [{ start: addr + 16, len: size0 }];
      let count = 0;
      for (let c = 0; c < chunks.length; c++) {
        const { start, len } = chunks[c]!;
        const blk = await this.r.read(start, len);
        let q = 0;
        while (q + 8 <= len && count < total) {
          const type = uint(blk, q, 2), size = uint(blk, q + 2, 2);
          const data = blk.subarray(q + 8, q + 8 + size);
          count++;
          if (type === 0x10) { const d = dv(data); chunks.push({ start: num(d, 0), len: num(d, 8) }); } else if (type !== 0) out.push({ type, data });
          q += 8 + size;
        }
      }
    }
    return out;
  }

  /** Alamat object header anak dengan nama tertentu pada grup akar (tautan kompak atau padat). */
  private async childAddress(name: string): Promise<number> {
    const msgs = await this.messages(this.rootHeader);
    for (const m of msgs) if (m.type === 0x06) { const l = this.parseLink(m.data); if (l?.name === name) return l.addr; }
    const info = msgs.find((m) => m.type === 0x02);
    if (info) {
      const d = dv(info.data), flags = info.data[1]!;
      let p = 2;
      if (flags & 1) p += 8;
      const heap = num(d, p), index = num(d, p + 8);
      if (heap >= 0 && index >= 0) {
        for (const id of await this.btreeV2Records(index, 5)) {
          const link = await this.heapObject(heap, id.subarray(4, 11));
          const l = this.parseLink(link);
          if (l?.name === name) return l.addr;
        }
      }
    }
    const symbol = msgs.find((m) => m.type === 0x11);
    if (symbol) unsupported("grup lama (symbol table)");
    return -1;
  }

  private parseLink(b: Uint8Array): { name: string; addr: number } | null {
    if (b[0] !== 1) return null;
    const flags = b[1]!;
    let p = 2, type = 0;
    if (flags & 0x08) type = b[p++]!;
    if (flags & 0x04) p += 8;
    if (flags & 0x10) p += 1;
    const lenBytes = 1 << (flags & 3);
    const nl = uint(b, p, lenBytes);
    p += lenBytes;
    const name = new TextDecoder().decode(b.subarray(p, p + nl));
    p += nl;
    if (type !== 0) return null;
    return { name, addr: num(dv(b), p) };
  }

  /** Rekaman B-tree v2 (hanya simpul daun akar; kedalaman lebih besar ditolak). Mengembalikan isi rekaman mentah. */
  private async btreeV2Records(addr: number, expectType: number): Promise<Uint8Array[]> {
    const h = await this.r.read(addr, 40);
    if (ascii(h, 0, 4) !== "BTHD") throw new Error("Header B-tree v2 tidak dikenali");
    const type = h[5]!, recSize = uint(h, 10, 2), depth = uint(h, 12, 2);
    if (type !== expectType) unsupported(`B-tree v2 tipe ${type}`);
    if (depth !== 0) unsupported("B-tree v2 bertingkat");
    const root = num(dv(h), 16), n = uint(h, 24, 2);
    if (n === 0) return [];
    const leaf = await this.r.read(root, 6 + n * recSize);
    if (ascii(leaf, 0, 4) !== "BTLF") throw new Error("Daun B-tree v2 tidak dikenali");
    return Array.from({ length: n }, (_, i) => leaf.subarray(6 + i * recSize, 6 + (i + 1) * recSize));
  }

  /** Objek terkelola pada fractal heap (blok langsung, atau blok tidak langsung satu tingkat). */
  private async heapObject(heapAddr: number, id: Uint8Array): Promise<Uint8Array> {
    const h = await this.r.read(heapAddr, 160);
    if (ascii(h, 0, 4) !== "FRHP") throw new Error("Header fractal heap tidak dikenali");
    const hv = dv(h);
    const idLen = uint(h, 5, 2), filterLen = uint(h, 7, 2), flags = h[9]!;
    if (filterLen !== 0) unsupported("fractal heap dengan filter");
    const maxManaged = uint(h, 10, 4);
    const tableWidth = uint(h, 110, 2);
    const startBlock = Number(hv.getBigUint64(112, true)), maxDirect = Number(hv.getBigUint64(120, true));
    const maxHeapBits = uint(h, 128, 2), rootRows = uint(h, 132 + 0, 2) /* start rows */;
    const rootAddr = num(hv, 134), curRows = uint(h, 142, 2);
    void rootRows; void idLen; void flags;
    if ((id[0]! >> 4 & 3) !== 0) unsupported("objek fractal heap bukan tipe terkelola");
    const offBytes = Math.ceil(maxHeapBits / 8);
    const lenBytes = Math.ceil(Math.log2(Math.min(maxDirect, maxManaged) + 1) / 8);
    const offset = uint(id, 1, offBytes), length = uint(id, 1 + offBytes, lenBytes);
    const checksum = (flags & 2) !== 0;
    const direct = async (addrB: number, blockOffset: number, blockSize: number) => {
      const blk = await this.r.read(addrB, blockSize);
      if (ascii(blk, 0, 4) !== "FHDB") throw new Error("Blok langsung fractal heap tidak dikenali");
      void checksum;
      const rel = offset - blockOffset;
      return blk.subarray(rel, rel + length);
    };
    if (curRows === 0) return direct(rootAddr, 0, startBlock);
    const blkSizeOfRow = (row: number) => row < 2 ? startBlock : startBlock * 2 ** (row - 1);
    const ind = await this.r.read(rootAddr, 5 + 8 + offBytes + curRows * tableWidth * 8 + 8);
    if (ascii(ind, 0, 4) !== "FHIB") throw new Error("Blok tidak langsung fractal heap tidak dikenali");
    const base = 5 + 8 + offBytes;
    let start = 0;
    for (let row = 0; row < curRows; row++) {
      const size = blkSizeOfRow(row);
      if (size > maxDirect) unsupported("fractal heap dengan blok tidak langsung bersarang");
      for (let col = 0; col < tableWidth; col++) {
        if (offset >= start && offset < start + size) {
          const a = num(dv(ind), base + (row * tableWidth + col) * 8);
          if (a < 0) throw new Error("Blok fractal heap tidak teralokasi");
          return direct(a, start, size);
        }
        start += size;
      }
    }
    throw new Error("Offset objek di luar fractal heap");
  }

  async dataset(name: string): Promise<Dataset> {
    const addr = await this.childAddress(name);
    if (addr < 0) throw new Error(`Dataset ${name} tidak ditemukan`);
    const msgs = await this.messages(addr);
    const space = msgs.find((m) => m.type === 0x01), type = msgs.find((m) => m.type === 0x03), layout = msgs.find((m) => m.type === 0x08);
    if (!space || !type || !layout) throw new Error(`Dataset ${name} tidak lengkap`);
    const sv = dv(space.data), rank = space.data[1]!, dimsAt = space.data[0] === 1 ? 8 : space.data[0] === 2 ? 4 : unsupported(`dataspace v${space.data[0]}`);
    const shape = Array.from({ length: rank }, (_, i) => num(sv, dimsAt + i * 8));
    const cls = type.data[0]! & 0x0f;
    if (cls !== 0) unsupported(`tipe data kelas ${cls}`);
    if ((type.data[1]! & 1) !== 0) unsupported("big-endian");
    const elemSize = uint(type.data, 4, 4), signed = (type.data[1]! & 0x08) !== 0;
    const lv = dv(layout.data);
    if (layout.data[0] !== 3 || layout.data[1] !== 2) unsupported(`layout v${layout.data[0]} kelas ${layout.data[1]}`);
    const dimensionality = layout.data[2]!;
    const btree = num(lv, 3);
    const chunk = Array.from({ length: dimensionality - 1 }, (_, i) => lv.getUint32(11 + i * 4, true));
    if (lv.getUint32(11 + (dimensionality - 1) * 4, true) !== elemSize) throw new Error("Ukuran elemen chunk tidak cocok");
    const filters: Dataset["filters"] = [];
    const pipe = msgs.find((m) => m.type === 0x0b);
    if (pipe) {
      const pv = dv(pipe.data), ver = pipe.data[0]!, n = pipe.data[1]!;
      let p = ver === 1 ? 8 : 2;
      for (let i = 0; i < n; i++) {
        const id = pv.getUint16(p, true);
        let nameLen = 0;
        if (ver === 1 || id >= 256) { nameLen = pv.getUint16(p + 2, true); p += 2; }
        const nv = pv.getUint16(p + 4, true);
        p += 6;
        if (ver === 1) p += Math.ceil(nameLen / 8) * 8; else p += nameLen;
        const params = Array.from({ length: nv }, (_, k) => pv.getUint32(p + k * 4, true));
        p += nv * 4;
        if (ver === 1 && nv % 2 === 1) p += 4;
        filters.push({ id, params });
      }
    }
    let fill: number | null = null;
    const fm = msgs.find((m) => m.type === 0x05);
    if (fm) {
      const v3 = fm.data[0] === 3, defined = v3 ? (fm.data[1]! & 0x20) !== 0 : fm.data[0] === 2 && fm.data[3] === 1;
      const o = v3 ? 2 : 4, f = dv(fm.data);
      if (defined && f.getUint32(o, true) === elemSize) fill = elemSize === 1 ? f.getInt8(o + 4) : f.getInt16(o + 4, true);
    }
    return { name, shape, chunk, elemSize, signed, btree, filters, fill };
  }

  /** Daftar chunk yang beririsan dengan jendela [r0,r1) x [c0,c1) beserta alamat dan ukuran terkompresi. */
  async chunksFor(ds: Dataset, r0: number, r1: number, c0: number, c1: number): Promise<{ row: number; col: number; addr: number; size: number; mask: number }[]> {
    const out: { row: number; col: number; addr: number; size: number; mask: number }[] = [];
    const [ch, cw] = ds.chunk as [number, number];
    const walk = async (addr: number) => {
      const head = await this.r.read(addr, 24);
      if (ascii(head, 0, 4) !== "TREE" || head[4] !== 1) throw new Error("Simpul B-tree chunk tidak dikenali");
      const level = head[5]!, n = uint(head, 6, 2);
      const keySize = 8 + 8 * 3;
      const body = await this.r.read(addr + 24, n * (keySize + 8) + keySize);
      const v = dv(body);
      for (let i = 0; i < n; i++) {
        const k = i * (keySize + 8);
        const size = v.getUint32(k, true), mask = v.getUint32(k + 4, true);
        const row = Number(v.getBigUint64(k + 8, true)), col = Number(v.getBigUint64(k + 16, true));
        const child = num(v, k + keySize);
        if (level > 0) { await walk(child); continue; }
        if (row < r1 && row + ch > r0 && col < c1 && col + cw > c0) out.push({ row, col, addr: child, size, mask });
      }
    };
    await walk(ds.btree);
    return out;
  }

  /** Baca jendela [r0,r1) x [c0,c1) sebagai larik bertipe sesuai dataset; sel tanpa chunk berisi nilai isian. */
  async readRegion(ds: Dataset, r0: number, r1: number, c0: number, c1: number): Promise<Int8Array | Int16Array> {
    if (r0 < 0 || c0 < 0 || r1 > ds.shape[0]! || c1 > ds.shape[1]! || r1 <= r0 || c1 <= c0) throw new RangeError("Jendela di luar grid");
    const h = r1 - r0, w = c1 - c0;
    const out = ds.elemSize === 1 ? new Int8Array(h * w) : ds.elemSize === 2 ? new Int16Array(h * w) : unsupported(`elemen ${ds.elemSize} byte`);
    if (ds.fill) out.fill(ds.fill);
    const [ch, cw] = ds.chunk as [number, number];
    const list = await this.chunksFor(ds, r0, r1, c0, c1);
    await Promise.all(list.map(async (c) => {
      const raw = await (this.r.readDirect ? this.r.readDirect(c.addr, c.size) : this.r.read(c.addr, c.size));
      const data = await decodeChunk(raw, ds, c.mask, ch * cw * ds.elemSize);
      const view = ds.elemSize === 1 ? new Int8Array(data.buffer, data.byteOffset, data.length) : new Int16Array(data.buffer, data.byteOffset, data.length / 2);
      for (let r = Math.max(r0, c.row); r < Math.min(r1, c.row + ch); r++) {
        const from = (r - c.row) * cw + (Math.max(c0, c.col) - c.col);
        const to = (r - r0) * w + (Math.max(c0, c.col) - c0);
        const len = Math.min(c1, c.col + cw) - Math.max(c0, c.col);
        out.set(view.subarray(from, from + len), to);
      }
    }));
    return out;
  }
}

async function inflate(b: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([b as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function decodeChunk(raw: Uint8Array, ds: Dataset, mask: number, expected: number): Promise<Uint8Array> {
  let data = raw;
  for (let i = ds.filters.length - 1; i >= 0; i--) {
    if (mask & (1 << i)) continue;
    const f = ds.filters[i]!;
    if (f.id === 1) data = await inflate(data);
    else if (f.id === 2) {
      const size = f.params[0] ?? ds.elemSize, n = data.length / size, out = new Uint8Array(data.length);
      for (let b = 0; b < size; b++) for (let e = 0; e < n; e++) out[e * size + b] = data[b * n + e]!;
      data = out;
    } else unsupported(`filter ${f.id}`);
  }
  if (data.length !== expected) throw new Error(`Ukuran chunk ${data.length} bukan ${expected}`);
  return data;
}
