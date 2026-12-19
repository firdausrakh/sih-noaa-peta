/**
 * Prakiraan hujan jangka pendek dari frame NOAA ERR: arah gerak hujan satu jam terakhir dicari dengan pencocokan blok,
 * lalu frame terakhir digeser mengikuti gerak itu. Hujan yang baru tumbuh atau mereda tidak diperkirakan.
 * Tanpa dependensi, karena dijalankan pekerjaan penggambar frame (scripts/noaa-peta.ts) di Node.
 */
import { DAS_CELLS } from "./dasCells.ts";
import { RAIN_SCALE, SLOT_SECONDS } from "./err.ts";

/** Naikkan bila cara menghitung prakiraan berubah: gambarnya dibuat ulang dengan nama baru dan catatannya dapat dibedakan. */
export const NOWCAST_VERSION = 1;
/** 18 langkah 10 menit = 3 jam. */
export const NOWCAST_STEPS = 18;
/** Gerak diukur antar frame berjarak 30 menit: pergeseran per 10 menit sering kurang dari satu sel. */
const LAG = 3;
/** Pasangan frame yang dipakai, mundur dari frame terakhir (mencakup satu jam terakhir). */
const PAIRS = 4;
const MIN_PAIRS = 2;

/** Pencocokan dikerjakan pada gambar setengah ukuran; satuan berikut dalam sel setengah ukuran. */
const HALF = 2, TILE = 12, WINDOW = 16, SEARCH = 9;

export interface Motion { cols: number; rows: number; tileCols: number; tileRows: number; dx: Float32Array; dy: Float32Array }
export interface RateFrame { t: number; grid: ArrayLike<number> }

/** Gauss terpisah dengan tepi diulang. */
function blur(src: Float32Array, cols: number, rows: number, sigma: number): Float32Array {
  const reach = Math.ceil(sigma * 2.5), kernel = Array.from({ length: 2 * reach + 1 }, (_, i) => Math.exp(-((i - reach) ** 2) / (2 * sigma * sigma)));
  const total = kernel.reduce((a, b) => a + b, 0);
  const pass = (input: Float32Array, dx: number, dy: number) => {
    const out = new Float32Array(input.length);
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      let s = 0;
      for (let k = -reach; k <= reach; k++) {
        const xx = Math.min(cols - 1, Math.max(0, x + k * dx)), yy = Math.min(rows - 1, Math.max(0, y + k * dy));
        s += input[yy * cols + xx]! * kernel[k + reach]!;
      }
      out[y * cols + x] = s / total;
    }
    return out;
  };
  return pass(pass(src, 1, 0), 0, 1);
}

/** Laju mentah (0,1 mm/jam) menjadi skala log setengah ukuran, agar inti hujan lebat tidak menguasai pencocokan. */
function prepare(grid: ArrayLike<number>, cols: number, rows: number): Float32Array {
  const w = Math.floor(cols / HALF), h = Math.floor(rows / HALF), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let j = 0; j < HALF; j++) for (let i = 0; i < HALF; i++) s += Math.log10(Math.max(1, grid[(y * HALF + j) * cols + x * HALF + i]!));
    out[y * w + x] = s / (HALF * HALF);
  }
  return blur(out, w, h, 1);
}

/** Puncak parabola dari tiga nilai galat (minimum di tengah), dalam -0,5..0,5. */
const subcell = (a: number, b: number, c: number) => {
  const d = a - 2 * b + c;
  return d > 0 ? Math.max(-0.5, Math.min(0.5, (a - c) / (2 * d))) : 0;
};

/** Gerak hujan per langkah 10 menit (dalam sel) pada petak TILE, atau null bila frame satu jam terakhir tidak cukup. */
export function rainMotion(frames: RateFrame[], cols: number, rows: number): Motion | null {
  const last = frames.at(-1);
  if (!last) return null;
  const byTime = new Map(frames.map((f) => [f.t, f.grid]));
  const cache = new Map<number, Float32Array>();
  const image = (t: number) => {
    const grid = byTime.get(t);
    if (!grid) return null;
    if (!cache.has(t)) cache.set(t, prepare(grid, cols, rows));
    return cache.get(t)!;
  };
  const w = Math.floor(cols / HALF), h = Math.floor(rows / HALF);
  const tc = Math.ceil(w / TILE), tr = Math.ceil(h / TILE);
  const sx = new Float32Array(tc * tr), sy = new Float32Array(tc * tr), sw = new Float32Array(tc * tr);
  const span = 2 * SEARCH + 1, cost = new Float64Array(span * span);
  let pairs = 0;
  for (let p = 0; p < PAIRS; p++) {
    const now = image(last.t - p * SLOT_SECONDS), before = image(last.t - (p + LAG) * SLOT_SECONDS);
    if (!now || !before) continue;
    pairs++;
    for (let ty = 0; ty < tr; ty++) for (let tx = 0; tx < tc; tx++) {
      const cx = tx * TILE + TILE / 2, cy = ty * TILE + TILE / 2;
      const x0 = Math.max(0, cx - WINDOW), x1 = Math.min(w, cx + WINDOW), y0 = Math.max(0, cy - WINDOW), y1 = Math.min(h, cy + WINDOW);
      let rain = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) rain += now[y * w + x]!;
      rain /= (x1 - x0) * (y1 - y0);
      if (rain < 0.02) continue;
      let best = 0;
      for (let vy = -SEARCH; vy <= SEARCH; vy++) for (let vx = -SEARCH; vx <= SEARCH; vx++) {
        let s = 0, n = 0;
        for (let y = Math.max(y0, vy); y < Math.min(y1, h + vy); y++) for (let x = Math.max(x0, vx); x < Math.min(x1, w + vx); x++) {
          const d = now[y * w + x]! - before[(y - vy) * w + x - vx]!;
          s += d * d;
          n++;
        }
        const i = (vy + SEARCH) * span + vx + SEARCH;
        // Sedikit memihak gerak kecil, agar medan hujan yang rata tidak menghasilkan gerak acak.
        cost[i] = s / n + 1e-4 * (vx * vx + vy * vy);
        if (cost[i]! < cost[best]!) best = i;
      }
      const bx = best % span, by = (best - bx) / span;
      // Minimum di tepi pencarian berarti tidak ada kecocokan yang meyakinkan.
      if (bx === 0 || by === 0 || bx === span - 1 || by === span - 1) continue;
      const fx = bx - SEARCH + subcell(cost[best - 1]!, cost[best]!, cost[best + 1]!);
      const fy = by - SEARCH + subcell(cost[best - span]!, cost[best]!, cost[best + span]!);
      const weight = rain / (0.02 + cost[best]!), k = ty * tc + tx;
      sx[k]! += fx * weight;
      sy[k]! += fy * weight;
      sw[k]! += weight;
    }
  }
  if (pairs < MIN_PAIRS) return null;
  // Petak tanpa hujan mengikuti tetangganya; jauh dari hujan, mengikuti gerak rata-rata seluruh kotak.
  const total = sw.reduce((a, b) => a + b, 0), meanX = total ? sx.reduce((a, b) => a + b, 0) / total : 0, meanY = total ? sy.reduce((a, b) => a + b, 0) / total : 0;
  const prior = total / sw.length * 0.05 || 1;
  const bx = blur(sx, tc, tr, 2), by = blur(sy, tc, tr, 2), bw = blur(sw, tc, tr, 2);
  const scale = HALF / LAG;
  return {
    cols, rows, tileCols: tc, tileRows: tr,
    dx: bx.map((v, i) => ((v + meanX * prior) / (bw[i]! + prior)) * scale),
    dy: by.map((v, i) => ((v + meanY * prior) / (bw[i]! + prior)) * scale),
  };
}

/** Geser frame terakhir sepanjang garis gerak (semi-Lagrange): tiap sel mengambil nilai dari asalnya di frame terakhir. */
export function advect(grid: ArrayLike<number>, m: Motion, steps = NOWCAST_STEPS): Int16Array[] {
  const { cols, rows, tileCols: tc, tileRows: tr } = m, size = TILE * HALF;
  const fromX = new Float32Array(cols * rows), fromY = new Float32Array(cols * rows);
  for (let i = 0; i < fromX.length; i++) { fromX[i] = i % cols; fromY[i] = Math.floor(i / cols); }
  const out: Int16Array[] = [];
  for (let s = 0; s < steps; s++) {
    const next = new Int16Array(cols * rows);
    for (let i = 0; i < next.length; i++) {
      const gx = Math.min(tc - 1, Math.max(0, (fromX[i]! + 0.5) / size - 0.5)), gy = Math.min(tr - 1, Math.max(0, (fromY[i]! + 0.5) / size - 0.5));
      const ax = Math.floor(gx), ay = Math.floor(gy), bx = Math.min(tc - 1, ax + 1), by = Math.min(tr - 1, ay + 1), u = gx - ax, v = gy - ay;
      const at = (f: Float32Array) => (f[ay * tc + ax]! * (1 - u) + f[ay * tc + bx]! * u) * (1 - v) + (f[by * tc + ax]! * (1 - u) + f[by * tc + bx]! * u) * v;
      const dx = at(m.dx), dy = at(m.dy);
      const x = (fromX[i]! -= dx), y = (fromY[i]! -= dy);
      // Asal di luar kotak tidak diketahui: dianggap tanpa hujan.
      if (x < 0 || y < 0 || x > cols - 1 || y > rows - 1) continue;
      const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(cols - 1, x0 + 1), y1 = Math.min(rows - 1, y0 + 1), p = x - x0, q = y - y0;
      next[i] = Math.round((grid[y0 * cols + x0]! * (1 - p) + grid[y0 * cols + x1]! * p) * (1 - q) + (grid[y1 * cols + x0]! * (1 - p) + grid[y1 * cols + x1]! * p) * q);
    }
    out.push(next);
  }
  return out;
}

/** Laju rata-rata tiap DAS (mm/jam, urutan DAS_CELLS) dari satu frame mentah selebar `cols`. */
export function dasRates(grid: ArrayLike<number>, cols: number): number[] {
  return DAS_CELLS.map(({ runs }) => {
    let sum = 0, n = 0;
    for (const [row, from, to] of runs) for (let x = from; x < to; x++) { sum += grid[row * cols + x]!; n++; }
    return Math.round((sum / n) * RAIN_SCALE * 100) / 100;
  });
}

/** Frame prakiraan untuk 3 jam setelah frame terakhir, atau null bila gerak tidak dapat dihitung. */
export function nowcast(frames: RateFrame[], cols: number, rows: number): Int16Array[] | null {
  const motion = rainMotion(frames, cols, rows);
  return motion && advect(frames.at(-1)!.grid, motion);
}
