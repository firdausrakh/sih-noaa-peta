# Frame hujan NOAA ERR

Menggambar citra intensitas hujan satelit dari data publik NOAA Enterprise Rain Rate (bucket S3
`noaa-enterprise-rainrate-pds`) untuk Jawa dan sekitarnya, menghitung prakiraan 3 jam ke depan dari pergerakan hujan, lalu menyimpannya ke
penyimpanan objek. Prakiraan ini bukan peringatan resmi.

Pekerjaan kedua mengambil prakiraan hujan ECMWF IFS 0,1 derajat (data terbuka ECMWF, CC-BY-4.0) setiap kali jalan model baru terbit.

Isi repo ini dibuat oleh skrip ekspor; jangan disunting langsung.

Pengaturan Actions: variabel `NOAA_ERR_BUCKET`; secret `R2_ACCOUNT_ID`, `NOAA_R2_ACCESS_KEY_ID`,
`NOAA_R2_SECRET_ACCESS_KEY`.
