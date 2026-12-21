# Gezy-Perpus

Aplikasi perpustakaan sekolah — Bun + Elysia + TypeScript + MariaDB.
SSO dan data master dari GezyLogin (issuer
`https://sso.pakgun.web.id`, klien `perpus`, rute mulai SSO
`https://perpus.pakgun.web.id/auth/sso/start`).

Peran: `admin`, `petugas`, `guru`, `murid`.

Rencana lengkap: `docs/RENCANA.md` (disetujui owner 2026-12-13).
Deploy: `docs/DEPLOY.md`. Pilot: `docs/PILOT.md`. Operasional: `docs/OPS.md`.

## Status 0.9.3 — lepas tautan SSO

Admin bisa melepas tautan GezyLogin anggota lokal dari halaman
Anggota (badge akun pusat + tombol Lepas tautan konfirmasi dua
langkah, tetap boleh saat master baca-saja) untuk membetulkan
Baris Gagal sinkronisasi bentrok tautan; endpoint admin-only
melepas central_user_id + idp_subject + central_role, mencabut
sesi, dan mencatat log audit di app_settings (tampil di halaman
Anggota). Pesan Baris Gagal bentrok menyebut baris lokal
persisnya (username lokal, nama, akun pusat pemegang tautan,
jalur pencocokan username/NIS). Sesudah dilepas, jalankan
Terapkan Sinkronisasi sebelum yang bersangkutan login SSO
lagi. Tanpa migrasi.

## Status 0.9.1 — favicon keluarga GezyTech

Favicon SVG sekeluarga GezyTech (kotak membulat cokelat `#92400e`,
simbol deretan buku di rak) di `favicon.svg` akar repo, disajikan
rute `GET /favicon.svg` dan dirujuk `<link rel="icon">` di
`index.html`. Tanpa migrasi.

## Status 0.9.0 — tutup enrolmen term lama + term mandiri otomatis

Perbaikan sebelum semester Genap (audit ganti periode nomor 4).
Enrolmen term aktif yang dibuat/dipastikan sinkronisasi menutup
enrolmen aktif term lain murid itu jadi `moved` (baris lama tetap
tersimpan sebagai riwayat), dan semua join kelas
(pinjaman/anggota/laporan/dashboard) disaring ke enrolmen aktif
term terbaru supaya tampilan tidak dobel sesudah ganti semester.
Reservasi menunggu/siap anggota nonaktif dibatalkan sesudah
sinkronisasi terapkan, saat anggota dinonaktifkan lokal, dan oleh
pekerjaan berkala; eksemplar siap diteruskan ke antrean aktif
berikutnya. Mode mandiri: term lokal yang sudah berakhir
digulirkan otomatis ke term kalender berikutnya (kelas + enrolmen
aktif disalin apa adanya, enrolmen lama ditutup) saat pinjam/
perpanjang, pekerjaan berkala, buat kelas, dan impor — buku Paket
tidak mati sesudah term pertama berakhir; naik kelas tetap
pekerjaan admin. Term pusat tidak pernah digulirkan lokal.
Saklar kelola lokal, paket mandiri, dan naik/turun app_admin
tidak berubah. Tanpa migrasi baru.

## Status 0.8.0 — naik/turun app_admin berlingkup

Pengguna tertaut pusat diselaraskan peran lokalnya mengikuti
peran efektif GezyLogin (pola pilot GezyPiket 1.14.0): guru yang
ditempatkan superadmin sebagai app_admin berlingkup Gezy-Perpus
naik `admin` saat sinkronisasi/login SSO, lingkup dicabut turun
kembali ke peran asalnya dan sesi lamanya dicabut. Flag petugas
melekat pada orang (kolom pin `role_override_role`, migrasi 007):
naik admin tidak menghapus flag, turun kembali jadi petugas, dan
flag tetap bisa diatur walau orangnya sedang admin. App_admin
non-mengajar ditarik lewat `/api/directory/staff`. Penurunan admin
aktif terakhir ditahan dan dicatat. Admin lokal murni tidak
disentuh sinkronisasi; mode mandiri dan saklar kelola lokal tidak
berubah.

## Status 0.7.0 — paket mandiri (tanpa GezyLogin)

Gezy-Perpus kini bisa dipakai sekolah tanpa GezyLogin. Mode
mandiri aktif bila `GEZYLOGIN_ISSUER=` dikosongkan eksplisit di
`.env` (atau `GEZYLOGIN_ENABLED=false`); env yang tidak ditulis
tetap mode terintegrasi seperti semula. Di mode mandiri tombol
SSO, menu Sinkronisasi, dan pengalih aplikasi disembunyikan;
yang jalan:

- Login lokal username + kata sandi (hash argon2id, tombol
  mata). Instalasi baru tanpa pengguna mendapat admin awal
  `admin` / `admin123` yang wajib ganti sandi saat login
  pertama. Ganti sandi mandiri tersedia.
- CRUD anggota lokal (admin): tambah, ubah, aktif/nonaktif,
  reset sandi, hapus hanya bila belum punya riwayat sirkulasi
  (selain itu ditolak beralasan, diarahkan nonaktifkan).
  Sandi awal anggota baru = isian admin atau username-nya,
  selalu wajib diganti.
- CRUD kelas lokal (admin): tambah, ubah, hapus hanya bila
  kosong; kelas hasil sinkronisasi pusat tidak diubah lokal.
- Impor CSV anggota: unggah berkas cara utama, tempel teks
  pilihan kedua, templat bisa diunduh. Header persis
  `username,nama,peran,kelas,phone,email,password` (koma,
  NIS/NIP sebagai teks supaya nol depan tidak hilang). Upsert
  per username, kolom kosong mempertahankan nilai lama, kelas
  yang belum ada dibuatkan dan dilaporkan, Baris Gagal
  ditampilkan beralasan per baris.
- Identitas sekolah lokal di Pengaturan (nama + footer),
  dipakai bila nama pusat belum pernah terbaca; tidak pernah
  menimpa nama pusat.

Di mode terintegrasi CRUD/impor ini tetap tersedia selama
saklar kelola lokal GezyLogin Aktif, dan terkunci 403 saat
Baca-saja (reset sandi + aktif/nonaktif tetap boleh).
Migrasi `006_standalone.sql` aditif: kolom `password_hash` +
`must_change_password`, `idp_subject` menjadi NULLable.

## Status 0.6.0 — saklar kelola lokal baca-saja GezyLogin

Saklar "Kelola pengguna & kelas lokal" per aplikasi di Panel
Admin GezyLogin > Klien Aplikasi kini dibaca Gezy-Perpus dari
respons Directory school/apps dan ikut laporan sinkronisasi
(`local_master_management`, cache persisten di `app_settings`,
tanpa migrasi). Hanya `false` tegas yang berarti Baca-saja;
belum pernah tahu/pusat gagal = Aktif. Anggota memang hanya
dari pusat (tidak ada buat/impor pengguna lokal), jadi saat
baca-saja halaman Anggota menampilkan banner keadaan dan
daftar tetap tampil; flag petugas murni lokal tidak ikut
terkunci, katalog/sirkulasi/laporan tidak disentuh.

## Status 0.5.2 — perbaikan zona waktu

Waktu sinkronisasi sempat tampil +7 jam (selesai 22.35 WIB
tampil 05.35 keesokan hari): `timezone: 'Z'` mysql2 hanya
konversi sisi klien, sedangkan sesi MariaDB mengikuti zona
server Asia/Jakarta sehingga TIMESTAMP kembali sebagai jam
dinding Jakarta lalu dibaca sebagai UTC. Pool kini memaku
`SET time_zone = '+00:00'` pada tiap koneksi; instant disimpan
UTC, API mengirim ISO UTC, UI memformat Asia/Jakarta sekali
(`src/time.ts`).

## Status 0.5.1 — jumlah eksemplar massal

Formulir Tambah buku kini punya isian Jumlah eksemplar
(1–500, bawaan 1) dan Awalan barcode opsional: buku dan
eksemplarnya dibuat dalam satu transaksi, barcode berurutan
`<awalan>-001`, `-002`, … melanjutkan nomor awalan yang sama
yang sudah ada; awalan kosong memakai pola `BK<id buku>-001`, …
Detail buku punya tombol Tambah eksemplar massal untuk menambah
stok judul yang sudah ada. API: `POST /api/v1/books` menerima
`copies: {count, barcodePrefix}` opsional, dan
`POST /api/v1/books/:id/copies/bulk`. Barcode bentrok
membatalkan seluruh transaksi.

## Status 0.5.0 — laporan, notifikasi, kesiapan pilot

0.5.0 menutup tahapan rencana (0.1 fondasi, 0.2 sinkronisasi,
0.3 katalog, 0.4 sirkulasi, 0.5 laporan + pilot):

- Migrasi `005_notifications.sql`: `notifications` dengan
  `dedup_key` unik per hari kalender Asia/Jakarta.
- Pekerjaan berkala dalam aplikasi (tiap jam + saat server
  mulai, idempoten, kegagalan satu tugas tidak menjatuhkan
  server): lepas reservasi siap yang melewati `ready_until` ke
  antrean berikutnya/tersedia, buat notifikasi jatuh tempo
  H-2 s.d. hari-H, terlambat, dan reservasi siap, bersihkan
  sesi + `login_states` kedaluwarsa. Log hanya jumlah.
- API laporan khusus admin/petugas (guru 403, murid 403):
  ringkasan, pinjaman aktif, terlambat, buku terpopuler,
  sirkulasi per kelas (enrolmen aktif), denda
  tertagih/lunas/dibebaskan, koleksi per jenis + kategori.
  Semua rentang tanggal dari-sampai (bawaan bulan berjalan
  Asia/Jakarta), daftar berpaginasi, unduh CSV tiap laporan.
- API notifikasi milik sendiri + lonceng topbar dengan badge
  dan panel (tandai dibaca satu/semua).
- UI Laporan asli menggantikan placeholder: pemilih rentang,
  kartu ringkasan, tabel tiap laporan, tombol CSV. Kartu
  anggota sederhana (NIS/NIP) dicetak dari Anggota oleh
  admin/petugas untuk pilot.
- `docs/PILOT.md` daftar periksa pilot satu kelas dan
  `docs/OPS.md` operasional ringkas (backup mysqldump harian,
  cek `/health`, rollback commit).
- Tes unit tanpa MariaDB: dedup notifikasi, pelepasan reservasi
  kedaluwarsa, rentang tanggal, CSV + ringkasan denda, urutan
  per kelas, otorisasi laporan murid/guru 403, notifikasi saya.

## Status 0.4.0 — sirkulasi

0.4.0 menambahkan sirkulasi di atas katalog 0.3.0:

- Migrasi `004_circulation.sql`: `loans` (eksemplar, anggota,
  jatuh tempo, snapshot denda/hari saat dipinjam, denda tercatat
  permanen saat kembali, lunas/dibebaskan dicatat siapa+kapan+
  catatan) dan `reservations` (antrean per judul:
  menunggu → siap ditahan 2 hari → selesai/batal).
- Transaksi MariaDB sungguhan: baris eksemplar (dan anggota)
  dikunci `SELECT ... FOR UPDATE`, status eksemplar berubah
  atomik dengan pinjaman — satu eksemplar tidak bisa dipinjam
  dua orang. Kuota dihitung per jenis koleksi (15 Paket + 2 Umum
  bersamaan sah). Jatuh tempo akhir hari kalender Asia/Jakarta;
  Paket mengikuti akhir term aktif hasil sinkronisasi. Denda =
  hari terlambat kalender Jakarta × snapshot (Rp0 tetap Rp0).
  Perpanjangan ditolak bila melewati batas jenis, sudah
  terlambat, atau ada antrean reservasi. Anggota nonaktif tidak
  bisa pinjam baru; denda belum lunas hanya peringatan petugas,
  tidak mengunci pinjaman.
- API: pinjam/kembali/perpanjang (barcode atau id), denda
  lunas/bebaskan beralasan, daftar pinjaman filter
  status/terlambat/denda/anggota/kelas + cari + paginasi,
  pinjaman + reservasi saya, cari anggota transaksi dengan
  kuota per jenis dan total denda. Transaksi khusus
  admin/petugas; anggota melihat miliknya sendiri.
- UI Sirkulasi asli: layar petugas pinjam (cari anggota, kuota,
  peringatan denda), kembali/perpanjang barcode dengan denda +
  tombol lunas/bebaskan, daftar pinjaman, antrean reservasi;
  murid/guru Pinjaman Saya + Reservasi Saya; tombol Reservasi
  di detail katalog saat eksemplar habis; Beranda ringkasan
  sirkulasi (dipinjam, terlambat, jatuh tempo 3 hari, reservasi
  siap — global untuk petugas, milik sendiri untuk peran lain).
- Tes unit tanpa MariaDB: jatuh tempo umum/paket, kuota per
  jenis, denda snapshot, perpanjangan, antrean, otorisasi peran.

## Status 0.3.0 — katalog

0.1.0 (fondasi: SSO PKCE, sesi terenkripsi, shell UI) sudah live
di https://perpus.pakgun.web.id dan login SSO terbukti jalan.
0.3.0 menambahkan katalog (mulai dari nol, impor CSV tersedia):

- Migrasi `003_catalog.sql`: `collection_types` (aturan pinjam
  per jenis koleksi — lama pinjam murid/staf atau jatuh tempo
  akhir semester aktif, kuota per peran dihitung per jenis,
  denda/hari boleh Rp0, batas perpanjangan; seed Umum: 7/14 hari,
  kuota 2/5, denda Rp1.000, perpanjangan maks 1; Paket: akhir
  semester, kuota 15/15, denda Rp0, tanpa perpanjangan),
  `categories`, `books`, `copies` (barcode unik, kondisi
  baik/rusak/hilang, status tersedia/dipinjam/direservasi).
  Stok diturunkan dari eksemplar, bukan angka manual.
- API katalog: CRUD jenis koleksi/kategori/buku/eksemplar
  (tulis admin/petugas; baca dan pencarian semua peran login
  termasuk murid), pencarian judul/penulis/ISBN + filter
  kategori/jenis/ketersediaan + paginasi, detail buku dengan
  eksemplar dan jumlah tersedia. Eksemplar dipinjam/direservasi
  tidak bisa dihapus; status dipinjam tidak bisa diset manual.
- Impor CSV berkas unggahan (admin/petugas, maks 1 MB): satu
  baris = satu eksemplar; kolom judul, penulis, penerbit, tahun,
  edisi, isbn, kategori, jenis_koleksi, lokasi_rak, barcode.
  Buku sama (ISBN sama, atau judul+penulis bila ISBN kosong)
  tidak diduplikasi; kategori baru dibuat otomatis; jenis harus
  sudah ada; Simulasi dulu, laporan dibuat/diperbarui/dilewati/
  gagal + Baris Gagal bernomor baris. Parser menangani koma
  dalam kutip dan pemisah titik koma. Unduh CSV katalog dan
  cetak label barcode eksemplar terpilih (CSS print).
- UI Katalog asli (cari/filter, detail, formulir buku+eksemplar,
  impor Simulasi→Terapkan, label), Pengaturan untuk
  admin/petugas: jenis koleksi + aturan pinjamnya dan kategori
  (panel Sinkronisasi tetap khusus admin), Beranda ringkasan
  katalog asli (judul, eksemplar, tersedia).
- Tes unit tanpa MariaDB: validasi jenis/buku/eksemplar,
  pencarian, CSV, rencana impor + dedup + Baris Gagal,
  otorisasi peran katalog.

0.2.0 menambahkan lapisan platform warisan GezyKBM:

- Migrasi `002_directory_sync.sql`: academic_years, terms, classes
  (central_id, grade_level, wali kelas), enrollments (unik
  murid+term), `users.central_role`.
- Klien Directory (`src/directory/client.ts`): token
  client_credentials scope `directory:read` dari
  `GEZYLOGIN_CLIENT_SECRET` (env saja); secret kosong = belum
  dikonfigurasi, SSO tetap jalan. Secret/token tidak pernah ke
  browser/log.
- Sinkronisasi data master (`src/directory/sync.ts`): satu arah
  pusat → lokal, cakupan ramping perpustakaan (periode aktif,
  kelas + wali, guru, murid, enrolmen aktif, phone; tanpa mapel
  dan penugasan mengajar). Simulasi dry-run, Terapkan di latar
  belakang, laporan dibuat/diperbarui/dilewati/gagal + Baris
  Gagal, riwayat `sync_runs`, run basi >15 menit ditandai gagal.
  Yang hilang dari pusat dinonaktifkan (sesi dicabut), tidak
  dihapus; admin lokal murni tidak disentuh; override petugas
  tidak ditimpa.
- Nama sekolah + footer pusat: cache persisten `app_settings`,
  `GET /api/v1/school`, segarkan saat sinkronisasi, berkala
  6 jam, sesudah login, dan dari pengalih aplikasi; tidak pernah
  kosong.
- Pengalih aplikasi header: `GET /api/v1/apps`, aplikasi sekarang
  ditandai "Sekarang", gagal → tautan Portal saja, cache 60 detik
  per pengguna.
- UI data asli: Beranda ringkasan anggota/kelas/status
  sinkronisasi, Anggota (cari/filter/paginasi, admin menetapkan/
  melepas petugas), Pengaturan admin panel Sinkronisasi.
  Sirkulasi/Laporan placeholder berlabel (0.4–0.5).
- Otorisasi: semua `/api/v1/*` butuh sesi; sinkronisasi + ubah
  peran khusus admin; anggota dibaca admin/petugas/guru.
- Tes unit tanpa MariaDB/jaringan pusat: `bun test`,
  `bun run typecheck`, `bun run lint`.

Belum terverifikasi live: sinkronisasi Directory, nama sekolah
pusat, dan pengalih aplikasi menunggu klien `perpus` dijadikan
confidential + secret diisi (urutan di `docs/DEPLOY.md` — deploy
0.2.0 dulu, jangan dibalik) dan migrasi 002 dijalankan di VPS.
Katalog 0.3.0, sirkulasi 0.4.0, dan laporan/notifikasi 0.5.0
menunggu deploy + migrasi 003/004/005 di VPS; transaksi
sirkulasi, pekerjaan berkala, dan agregasi laporan belum diuji
terhadap MariaDB sungguhan (tes unit tanpa DB).

## Menjalankan

```sh
cp .env.example .env   # isi nilai sebenarnya; jangan commit .env
bun install
bun run migrate
bun run start
```
