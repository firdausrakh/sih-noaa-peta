/** Skala warna hujan satelit, dipakai peta (legenda) dan penggambar frame di GitHub Actions (tanpa dependensi). */
/** Titik warna dBZ → intensitas hujan satelit NOAA ERR (sama dengan web monitoring lama); di antara titik diinterpolasi linear. */
export const RADAR_COLORS: [number, [number, number, number]][] = [
  [5, [116, 249, 246]], [10, [64, 148, 247]], [15, [15, 0, 243]], [20, [116, 250, 78]], [25, [88, 196, 58]], [30, [68, 152, 41]], [35, [252, 254, 83]],
  [40, [245, 203, 69]], [45, [236, 126, 51]], [50, [230, 50, 36]], [55, [184, 36, 26]], [60, [138, 25, 17]], [65, [233, 51, 247]], [70, [140, 26, 244]],
];
/** Warna hujan satelit untuk nilai dBZ: transparan di bawah titik pertama, gradasi halus di antara titik, warna terakhir di atasnya. */
export function rainColorAt(dbz: number): [number, number, number] | null {
  const first = RADAR_COLORS[0]!, last = RADAR_COLORS[RADAR_COLORS.length - 1]!;
  if (!Number.isFinite(dbz) || dbz < first[0]) return null;
  if (dbz >= last[0]) return last[1];
  const i = RADAR_COLORS.findIndex(([t]) => t > dbz);
  const [t0, c0] = RADAR_COLORS[i - 1]!, [t1, c1] = RADAR_COLORS[i]!;
  const k = (dbz - t0) / (t1 - t0);
  return [0, 1, 2].map((j) => Math.round(c0[j]! + (c1[j]! - c0[j]!) * k)) as [number, number, number];
}

/** Ambang laju (mm/jam) yang dipetakan ke titik skala: tepi bawah tiap kelas pada legenda (RAIN_CLASSES). */
const MMH_STOPS: [number, number][] = [[0.1, 5], [1, 20], [5, 35], [10, 45], [20, 55], [50, 70]];
/** Warna untuk laju NOAA ERR dalam mm/jam; di bawah 0,1 transparan, di antara ambang diinterpolasi linear. */
export function mmhColor(mmh: number): [number, number, number] | null {
  if (!(mmh >= MMH_STOPS[0]![0])) return null;
  const i = MMH_STOPS.findIndex(([r]) => r > mmh);
  if (i < 0) return rainColorAt(MMH_STOPS.at(-1)![1]);
  const [r0, d0] = MMH_STOPS[i - 1]!, [r1, d1] = MMH_STOPS[i]!;
  return rainColorAt(d0 + ((mmh - r0) / (r1 - r0)) * (d1 - d0));
}
