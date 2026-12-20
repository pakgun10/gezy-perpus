# Deploy Gezy-Perpus di VPS

Pola yang sama dengan GezyKBM: Cloudflare → Nginx → Bun di
`127.0.0.1:3026`, MariaDB 10.11, systemd. HTTPS origin memakai
sertifikat Let's Encrypt.

## 1. Database

```sql
CREATE DATABASE gezyperpus CHARACTER SET utf8mb4;
CREATE USER 'gezyperpus'@'127.0.0.1' IDENTIFIED BY '<sandi-kuat>';
GRANT ALL PRIVILEGES ON gezyperpus.* TO 'gezyperpus'@'127.0.0.1';
FLUSH PRIVILEGES;
```

## 2. Kode dan .env

```bash
sudo mkdir -p /srv/gezyperpus
sudo chown "$USER" /srv/gezyperpus
git clone git@github.com:pakgun10/gezy-perpus.git /srv/gezyperpus
cd /srv/gezyperpus
bun install --frozen-lockfile
cp .env.example .env
```

Isi `.env`: `DB_PASSWORD` sesuai langkah 1 dan `SESSION_KEY`
base64 32 byte:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

`GEZYLOGIN_CLIENT_SECRET` dikosongkan dulu (klien public + PKCE).
Jangan commit `.env`.

## 3. Migrasi

```bash
cd /srv/gezyperpus && bun run migrate
```

## 4. systemd

`/etc/systemd/system/gezyperpus.service`:

```ini
[Unit]
Description=Gezy-Perpus
After=network.target mariadb.service

[Service]
WorkingDirectory=/srv/gezyperpus
EnvironmentFile=/srv/gezyperpus/.env
ExecStart=/home/<user>/.bun/bin/bun run src/index.ts
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now gezyperpus
curl -s http://127.0.0.1:3026/health
```

Harus menjawab `{"status":"ok","db":"ok","version":"0.4.0"}`.

## 5. Nginx

Vhost `perpus.pakgun.web.id` meneruskan **semua** rute ke aplikasi
(UI disajikan aplikasi, bukan statis Nginx — pelajaran dari
GezyKBM: `/api/*` dan `/auth/*` yang tidak diteruskan akan
mengembalikan HTML, bukan respons aplikasi):

```nginx
server {
    server_name perpus.pakgun.web.id;
    # ssl_certificate ... (Let's Encrypt)

    location / {
        proxy_pass http://127.0.0.1:3026;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

```bash
sudo nginx -t && sudo systemctl reload nginx
curl -s https://perpus.pakgun.web.id/health
```

## 6. Klien GezyLogin

Di Panel Admin GezyLogin daftarkan klien `perpus` sebagai
**public client** dulu:

- redirect URI: `https://perpus.pakgun.web.id/auth/callback`
- sso_start_url: `https://perpus.pakgun.web.id/auth/sso/start`

## 7. Update ke 0.2.0 + jadikan klien confidential

Urutan wajib, **jangan dibalik**: klien confidential wajib
mengirim secret saat tukar code SSO, jadi menjadikannya
confidential sebelum aplikasi mengirim secret akan memutus
login SSO.

1. Deploy 0.2.0 dulu (aplikasi sudah siap membaca
   `GEZYLOGIN_CLIENT_SECRET` dan mengirimnya pada callback SSO):

   ```bash
   cd /srv/gezyperpus
   git pull
   bun install --frozen-lockfile
   bun run migrate
   sudo systemctl restart gezyperpus
   curl -s https://perpus.pakgun.web.id/health
   ```

   `/health` harus menjawab versi `0.2.0`. Pada tahap ini menu
   Pengaturan → Sinkronisasi masih melaporkan "belum
   dikonfigurasi" — itu normal, SSO tetap jalan.

2. Di Panel Admin GezyLogin → Daftar Klien → `perpus`, klik
   **Jadikan confidential** dan buat secret. Secret hanya tampil
   sekali; salin saat itu juga.

3. Isi secret itu ke `/srv/gezyperpus/.env` sebagai
   `GEZYLOGIN_CLIENT_SECRET=...` (jangan commit .env), lalu
   restart:

   ```bash
   sudo systemctl restart gezyperpus
   ```

4. Masuk sebagai admin, buka Pengaturan → Sinkronisasi
   Directory: status harus "Terkonfigurasi". Jalankan
   **Simulasi** dulu, periksa laporan + Baris Gagal, baru
   **Terapkan**. Sesudahnya Beranda/Anggota menampilkan data
   asli, nama sekolah/footer mengikuti pusat, dan pengalih
   aplikasi header menampilkan daftar aplikasi Directory.

## 8. Update ke 0.3.0 (katalog)

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
bun run migrate
sudo systemctl restart gezyperpus
curl -s https://perpus.pakgun.web.id/health
```

`/health` harus menjawab versi `0.3.0`. Migrasi 003 membuat
tabel katalog dan men-seed jenis koleksi Umum + Paket (tidak
menimpa aturan yang sudah diubah). Katalog mulai dari nol:
petugas/admin menambah buku manual atau impor CSV dari menu
Katalog (Simulasi dulu, baru Terapkan), dan mengatur jenis
koleksi/kategori di Pengaturan.

## 9. Update ke 0.4.0 (sirkulasi)

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
bun run migrate
sudo systemctl restart gezyperpus
curl -s https://perpus.pakgun.web.id/health
```

`/health` harus menjawab versi `0.4.0`. Migrasi 004 membuat
tabel `loans` + `reservations`. Sirkulasi butuh anggota hasil
sinkronisasi Directory (pinjaman Paket jatuh tempo akhir term
aktif dari tabel `terms`) dan eksemplar berbarcode dari katalog.
Uji alur meja petugas: cari anggota (nama/NIS/NIP), pinjamkan
barcode, kembalikan, perpanjang, dan reservasi dari Katalog
saat eksemplar habis.

## 10. Update ke 0.5.0 (laporan + notifikasi + pilot)

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
bun run migrate
sudo systemctl restart gezyperpus
curl -s https://perpus.pakgun.web.id/health
```

`/health` harus menjawab versi `0.5.0`. Migrasi 005 membuat
tabel `notifications`. Pekerjaan berkala berjalan sendiri di
dalam aplikasi (tiap jam + saat server mulai): reservasi siap
kedaluwarsa dilepas, notifikasi jatuh tempo/terlambat/reservasi
siap dibuat tanpa dobel per hari, sesi kedaluwarsa dibersihkan.
Menu Laporan (admin/petugas) menampilkan ringkasan, pinjaman
aktif, terlambat, buku terpopuler, sirkulasi per kelas, denda,
dan koleksi, dengan rentang tanggal dan unduh CSV. Lonceng di
topbar menampilkan notifikasi anggota yang login. Pilot satu
kelas mengikuti `docs/PILOT.md`; operasional harian
`docs/OPS.md`.

## 11. Update ke 0.5.1 (jumlah eksemplar massal)

Tanpa migrasi baru:

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
sudo systemctl restart gezyperpus
curl -s https://perpus.pakgun.web.id/health
```

`/health` harus menjawab versi `0.5.1`. Formulir Tambah buku
punya isian Jumlah eksemplar + Awalan barcode (mis.
`PAKET-MAT7` → `PAKET-MAT7-001` … berurutan, melanjutkan nomor
yang sudah ada); detail buku punya Tambah eksemplar massal.

## 12. Update ke 0.5.2 (perbaikan zona waktu)

Tanpa migrasi baru. Pool memaku `time_zone` sesi MariaDB ke
UTC; sebelum ini waktu sinkronisasi tampil +7 jam di Beranda
dan riwayat. Baris lama yang ditulis `NOW()`/`CURRENT_TIMESTAMP`
(sync_runs, notifikasi, katalog) tersimpan benar dan langsung
tampil benar sesudah update; sesi login lama bisa kedaluwarsa
lebih cepat sekali ini — masuk lagi saja.

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
sudo systemctl restart gezyperpus
curl -s https://perpus.pakgun.web.id/health
```

`/health` harus menjawab versi `0.5.2`, dan waktu sinkronisasi
terakhir di Beranda harus sama dengan jam dinding WIB saat
sinkronisasi berjalan.

## 13. Update ke 0.6.0 (saklar kelola lokal baca-saja)

Tanpa migrasi baru, tanpa dependensi baru. Saklar "Kelola
pengguna & kelas lokal" GezyLogin dibaca dari respons
Directory dan ditampilkan di halaman Anggota + laporan
sinkronisasi; flag petugas tetap lokal.

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
sudo systemctl restart gezyperpus
curl -s https://perpus.pakgun.web.id/health
```

`/health` harus menjawab versi `0.6.0`. Dari live 0.5.0 pull
sekalian membawa 0.5.1 (eksemplar massal) dan 0.5.2 (zona
waktu).

## 14. Update ke 0.7.0 (paket mandiri)

Ada migrasi aditif `006_standalone.sql` (kolom sandi lokal),
wajib dijalankan sebelum restart. Tanpa dependensi baru.
Instalasi terintegrasi tidak berubah perilakunya; seed admin
awal hanya jalan bila tabel users benar-benar kosong.

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
bun run migrate
sudo systemctl restart gezyperpus
curl -s https://perpus.pakgun.web.id/health
```

`/health` harus menjawab versi `0.7.0`.

### Install mandiri di sekolah lain (tanpa GezyLogin)

Sama seperti install biasa (database + `.env` + migrasi +
service), bedanya di `.env`:

```ini
GEZYLOGIN_ISSUER=
GEZYLOGIN_CLIENT_SECRET=
```

`SESSION_KEY` tetap wajib (enkripsi sesi). Sesudah service
jalan, buka aplikasinya dan masuk sebagai `admin` / `admin123`,
ganti sandinya, atur nama sekolah di Pengaturan, buat kelas,
lalu impor anggota dari CSV di halaman Anggota.

## Update berikutnya

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
bun run migrate
sudo systemctl restart gezyperpus
```

## 15. Update ke 0.8.0 (naik/turun app_admin berlingkup)

Ada migrasi aditif `007_role_override_role.sql` (kolom pin peran
lokal/flag petugas), wajib dijalankan sebelum restart. Tanpa
dependensi baru. Sesudah deploy, penempatan app_admin berlingkup
Gezy-Perpus di GezyLogin berlaku lewat Sinkronkan Sekarang atau
login SSO berikutnya; pencabutan lingkup menurunkan peran dan
mencabut sesi lamanya.

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
bun run migrate
sudo systemctl restart gezyperpus
curl -s https://perpus.pakgun.web.id/health
```

`/health` harus menjawab versi `0.8.0`.
