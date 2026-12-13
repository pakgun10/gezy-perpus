# Rencana Gezy-Perpus

Aplikasi perpustakaan sekolah dengan stack dan pola platform yang sama
seperti GezyKBM (gezy-lms 0.6.0): Bun + Elysia + TypeScript + MariaDB,
SSO GezyLogin, sinkronisasi data master Directory.

Status: usulan, belum dibangun. Disusun 2026-12-13 dari audit gezy-lms
(HEAD 954bdfa) dan perbandingan repo perpustakaan publik
(SaltyAom/vibe-book-rental, salimderco/LIBMS).

## Prinsip

- GezyLogin adalah sumber kebenaran identitas dan data master.
  Gezy-Perpus tidak punya kata sandi lokal.
- Pusat menang data master; data kerja perpustakaan (katalog,
  eksemplar, pinjaman, denda, reservasi) tidak pernah disentuh
  sinkronisasi.
- Murid/guru yang hilang dari pusat dinonaktifkan, tidak dihapus,
  supaya riwayat pinjaman tetap utuh.
- Secret hanya dari env, tidak pernah ke browser, tidak di-commit.

## Fitur platform (warisan GezyKBM)

1. **SSO GezyLogin** — OIDC authorization code + PKCE, issuer
   `https://sso.pakgun.web.id`, rute mulai seragam
   `/auth/sso/start`, callback `/auth/callback`, sesi server-side
   dengan token terenkripsi AES-256-GCM.
2. **Klien confidential opsional** — `GEZYLOGIN_CLIENT_SECRET` dari
   env saja; wajib untuk sinkronisasi Directory
   (client_credentials, scope `directory:read`); tanpa secret SSO
   tetap jalan dengan PKCE dan menu Sinkronisasi melaporkan
   "belum dikonfigurasi" beserta petunjuknya.
   Urutan deploy wajib: aplikasi dulu, baru jadikan klien
   confidential di Panel Admin GezyLogin, isi secret, restart.
   Membaliknya memutus login SSO.
3. **Sinkronisasi data master Directory** — satu arah pusat -> lokal:
   periode aktif, kelas + wali kelas, guru, murid, enrolmen aktif,
   nomor phone. Ada Simulasi (dry-run), Sinkronkan di latar
   belakang, laporan dibuat/diperbarui/dilewati/gagal + Baris Gagal,
   dan riwayat run. Admin lokal murni tidak disentuh.
   - Penyesuaian dari GezyKBM: mapel dan penugasan mengajar tidak
     disinkronkan karena tidak dipakai sirkulasi perpustakaan,
     kecuali bila kategori koleksi mau dikaitkan ke mapel.
   - Nomor phone dipakai untuk pengingat jatuh tempo; bisa
     dimatikan bila tidak diperlukan (minimasi data pribadi).
4. **Pengalih aplikasi header** — tombol grid "Aplikasi" dari
   Directory `GET /api/directory/users/:sub/apps`; aplikasi sekarang
   ditandai "Sekarang"; gagal -> hanya tautan Portal; cache server
   60 detik per pengguna.
5. **Nama sekolah + teks footer pusat** — dari
   `GET /api/directory/school`, cache persisten di `app_settings`,
   disegarkan saat sinkronisasi, berkala, dan sesudah login;
   pusat gagal -> cache terakhir/bawaan, tidak pernah kosong.
6. **Tampilan live data asli** — Beranda, Katalog, Sirkulasi,
   Anggota, Laporan membaca API asli hasil sinkronisasi; data
   contoh hanya pada pratinjau sebelum login dan berlabel pratinjau.
7. **Navigasi bawah HP + footer baku dua baris** — sama seperti
   aplikasi Gezy lain; versi footer dari sumber yang sama dengan
   `/health`.

## Peran

- `admin` — semua, termasuk sinkronisasi dan pengaturan.
- `petugas` (pustakawan) — katalog, eksemplar, sirkulasi, denda,
  laporan. Peran pusat tidak punya petugas, jadi peran ini
  ditetapkan admin secara lokal dan sinkronisasi tidak boleh
  menimpanya (perlu penanda override lokal).
- `guru` — katalog, pinjam untuk diri sendiri, reservasi, riwayat.
- `murid` — katalog, pinjam untuk diri sendiri, reservasi, riwayat.

Pemetaan pusat: admin/superadmin -> admin, guru -> guru,
murid -> murid, ortu tidak disinkronkan.

## Fitur perpustakaan (domain baru)

### Katalog dan eksemplar
- Buku: judul, penulis, penerbit, tahun, edisi, ISBN, kategori,
  rak/lokasi, deskripsi, cover.
- Eksemplar per buku: kode inventaris/barcode unik, kondisi
  (baik/rusak/hilang), status (tersedia/dipinjam/reservasi).
  Stok dihitung dari eksemplar, bukan angka manual.
- Pencarian dan filter: judul/penulis/ISBN/kategori/ketersediaan.
- Import katalog dari berkas CSV yang diunggah (bukan hanya tempel
  teks), dengan laporan baris gagal seperti sinkronisasi.
- Cetak label barcode eksemplar dan kartu anggota (NIS/NIP dari
  data sinkronisasi).

### Sirkulasi
- Pinjam, kembali, perpanjang — transaksional, tidak bisa dua
  orang meminjam eksemplar yang sama.
- Jatuh tempo, kuota per peran, batas perpanjangan, denda per hari
  — semua diatur admin di pengaturan (loan policy).
- Denda tercatat saat pengembalian dan tidak hilang; pembayaran/
  pembebasan denda tercatat siapa dan kapan.
- Reservasi antrean untuk buku yang semua eksemplarnya dipinjam;
  otomatis terpenuhi saat ada pengembalian.
- Anggota nonaktif (hilang dari pusat) tidak bisa pinjam baru;
  pinjaman aktifnya tetap tercatat sampai kembali.

### Laporan dan notifikasi
- Pinjaman aktif, terlambat, buku populer, sirkulasi per kelas,
  ekspor CSV.
- Notifikasi dalam aplikasi: jatuh tempo dekat, terlambat,
  reservasi siap. Pengingat WhatsApp memakai nomor phone hasil
  sinkronisasi adalah fase lanjutan, bukan MVP.

## Usulan identitas aplikasi

- Repo baru: `Gunanto/gezy-perpus` (privat, deploy key sendiri).
- Domain: `perpus.pakgun.web.id`.
- Klien GezyLogin: `perpus`, redirect
  `https://perpus.pakgun.web.id/auth/callback`,
  sso_start_url `https://perpus.pakgun.web.id/auth/sso/start`.
- Database MariaDB terpisah dari GezyKBM, di VPS yang sama atau
  VPS lain mengikuti pola aplikasi Gezy yang sudah ada.

## Tahapan rilis

- **0.1.0 Fondasi** — repo, migrasi awal, SSO, shell UI
  (sidebar/bottom nav/footer baku), `/health`.
- **0.2.0 Sinkronisasi** — klien confidential, menu admin
  Sinkronisasi (simulasi, terapkan, riwayat), nama sekolah pusat,
  pengalih aplikasi.
- **0.3.0 Katalog** — buku, eksemplar, pencarian, import CSV,
  label barcode.
- **0.4.0 Sirkulasi** — pinjam/kembali/perpanjang, jatuh tempo,
  kuota, denda, reservasi.
- **0.5.0 Laporan + pilot** — laporan CSV, notifikasi, uji pilot
  satu kelas, lalu buka untuk semua.

## Keputusan yang perlu diambil owner

1. Nama repo/domain/client_id di atas dipakai, atau nama lain?
2. Mapel ikut disinkronkan untuk kategori koleksi, atau tidak?
3. Nomor phone disinkronkan untuk pengingat, atau tidak?
4. Aturan sirkulasi awal: lama pinjam murid/guru, kuota, denda
   per hari, batas perpanjangan.
5. Katalog awal diimpor dari data yang sudah ada (Excel/SLiMS),
   atau mulai dari nol?
