"""Baca pesan GRIB curah hujan ECMWF (tp, kumulatif) dan cetak nilai wilayah kerja sebagai JSON.

python ifs-decode.py <berkas.grib2> <lat utara> <lon barat> <langkah derajat> <baris> <kolom>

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
        if ec.codes_get(g, "jScansPositively") or ec.codes_get(g, "iScansNegatively") or abs(di - step) > 1e-6 or abs(dj - step) > 1e-6:
            raise SystemExit("Susunan grid ECMWF berubah")
        values = ec.codes_get_values(g)
        r0, c0 = round((lat0 - north) / dj), round(((west - lon0) % 360) / di)
        total = [round(float(values[(r0 + r) * ni + (c0 + c) % ni]) * scale, 3) for r in range(rows) for c in range(cols)]
        if r0 < 0 or r0 + rows > nj:
            raise SystemExit("Wilayah kerja di luar grid")
        out.append({"step": int(ec.codes_get(g, "endStep")), "total": total})
        ec.codes_release(g)
json.dump(out, sys.stdout)
