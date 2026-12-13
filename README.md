# Gezy-Perpus

Aplikasi perpustakaan sekolah — Bun + Elysia + TypeScript + MariaDB.
SSO dan data master dari GezyLogin (issuer
`https://sso.pakgun.web.id`, klien `perpus`, rute mulai SSO
`https://perpus.pakgun.web.id/auth/sso/start`).

Peran: `admin`, `petugas`, `guru`, `murid`.

Rencana lengkap: `docs/RENCANA.md` (disetujui owner 2026-12-13).
Deploy: `docs/DEPLOY.md`.

## Status 0.2.0 — lapisan platform

0.1.0 (fondasi: SSO PKCE, sesi terenkripsi, shell UI) sudah live
di https://perpus.pakgun.web.id dan login SSO terbukti jalan.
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
  Katalog/Sirkulasi/Laporan placeholder berlabel (0.3–0.5).
- Otorisasi: semua `/api/v1/*` butuh sesi; sinkronisasi + ubah
  peran khusus admin; anggota dibaca admin/petugas/guru.
- Tes unit tanpa MariaDB/jaringan pusat: `bun test` (43 tes),
  `bun run typecheck`, `bun run lint`.

Belum terverifikasi live: sinkronisasi Directory, nama sekolah
pusat, dan pengalih aplikasi menunggu klien `perpus` dijadikan
confidential + secret diisi (urutan di `docs/DEPLOY.md` — deploy
0.2.0 dulu, jangan dibalik) dan migrasi 002 dijalankan di VPS.

## Menjalankan

```sh
cp .env.example .env   # isi nilai sebenarnya; jangan commit .env
bun install
bun run migrate
bun run start
```
