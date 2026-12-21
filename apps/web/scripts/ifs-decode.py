"""Baca pesan GRIB curah hujan (tp, kumulatif) ECMWF atau NOAA dan cetak nilainya di grid tujuan sebagai JSON.

python ifs-decode.py <berkas.grib2> <lat utara> <lon barat> <langkah derajat> <baris> <kolom>

Grid sumber yang jaraknya berbeda (0,25 derajat) diinterpolasi bilinear.
Keluaran: [{"step": jam, "total": [mm, ...]}, ...], baris dari utara. Perlu paket eccodes (pemadatan CCSDS).
"""
import json
import sys

import eccodes as ec

path = sys.argv[1]
north, west, step = map(float, sys.argv[2:5])
rows, cols = map(int, sys.argv[5:7])
out = []
with open(path, "rb") as f:
    while (g := ec.codes_grib_new_from_file(f)) is not None:
        name, units = ec.codes_get(g, "shortName"), ec.codes_get(g, "units")
        scale = {"m": 1000.0, "kg m**-2": 1.0, "mm": 1.0}.get(units)
        if name != "tp" or scale is None:
            raise SystemExit(f"Pesan tidak dikenal: {name} ({units})")
        ni, nj = ec.codes_get(g, "Ni"), ec.codes_get(g, "Nj")
        lat0, lon0 = ec.codes_get(g, "latitudeOfFirstGridPointInDegrees"), ec.codes_get(g, "longitudeOfFirstGridPointInDegrees")
        di, dj = ec.codes_get(g, "iDirectionIncrementInDegrees"), ec.codes_get(g, "jDirectionIncrementInDegrees")
        if ec.codes_get(g, "jScansPositively") or ec.codes_get(g, "iScansNegatively"):
            raise SystemExit("Susunan grid sumber berubah")
        values = ec.codes_get_values(g)
        # Dibulatkan agar titik yang tepat di grid sumber tidak bergeser oleh galat pecahan.
        y = [round((lat0 - north + r * step) / dj, 6) for r in range(rows)]
        x = [round(((west + c * step - lon0) % 360) / di, 6) for c in range(cols)]
        if y[0] < 0 or y[-1] > nj - 1:
            raise SystemExit("Wilayah tujuan di luar grid sumber")

        def at(yy, xx):
            a, b = int(yy), int(xx)
            f, g_ = yy - a, xx - b
            v = lambda j, i: float(values[min(j, nj - 1) * ni + i % ni])
            return (v(a, b) * (1 - g_) + v(a, b + 1) * g_) * (1 - f) + (v(a + 1, b) * (1 - g_) + v(a + 1, b + 1) * g_) * f

        total = [round(at(yy, xx) * scale, 3) for yy in y for xx in x]
        ec.codes_set(g, "stepUnits", 1)
        out.append({"step": int(ec.codes_get(g, "endStep")), "total": total})
        ec.codes_release(g)
json.dump(out, sys.stdout)
