# Operasional Gezy-Perpus (ringkas)

Pola sama dengan GezyKBM: Cloudflare → Nginx → Bun
`127.0.0.1:3026`, MariaDB 10.11, systemd unit `gezyperpus`,
kode di `/srv/gezyperpus`. Deploy/update: `docs/DEPLOY.md`.
Semua perintah di bawah dijalankan owner di VPS.

## Cek sehat

```bash
curl -s https://perpus.pakgun.web.id/health
systemctl status gezyperpus mariadb --no-pager
journalctl -u gezyperpus -n 100 --no-pager
```

`/health` harus menjawab
`{"status":"ok","db":"ok","version":"0.5.0"}` (versi mengikuti
rilis terpasang). Log berkala `[berkala] ...` hanya berisi
jumlah (reservasi dilepas, notifikasi baru, sesi dibersihkan),
tanpa data pribadi.

## Backup harian

Contoh backup mysqldump database `gezyperpus` saja (bukan
database aplikasi lain), simpan di luar direktori aplikasi:

```bash
mkdir -p /var/backups/gezyperpus
mysqldump --single-transaction -u gezyperpus -p gezyperpus \
  | gzip > /var/backups/gezyperpus/gezyperpus-$(date +%F).sql.gz
```

Jadwalkan dengan cron/systemd timer pilihan owner, misalnya
cron harian 02.00:

```cron
0 2 * * * mysqldump --single-transaction -u gezyperpus -p'<sandi>' gezyperpus | gzip > /var/backups/gezyperpus/gezyperpus-$(date +\%F).sql.gz
```

Sandi di crontab terlihat proses lain; lebih aman memakai
`~/.my.cnf` berizin 600 milik user backup. Periksa berkas
backup ada dan ukurannya masuk akal; uji restore ke database
uji (bukan produksi) sebelum benar-benar dibutuhkan:

```bash
mysql -u root -p -e "CREATE DATABASE gezyperpus_uji"
gunzip -c /var/backups/gezyperpus/gezyperpus-YYYY-MM-DD.sql.gz \
  | mysql -u root -p gezyperpus_uji
```

## Update dan rollback

Update mengikuti `docs/DEPLOY.md`: `git pull`,
`bun install --frozen-lockfile`, `bun run migrate`,
`systemctl restart gezyperpus`, cek `/health`.

Bila versi baru bermasalah, rollback kode ke commit sebelumnya:

```bash
cd /srv/gezyperpus
git log --oneline -5
git checkout <commit-lama>
bun install --frozen-lockfile
sudo systemctl restart gezyperpus
curl -s https://perpus.pakgun.web.id/health
```

Migrasi tidak pernah di-rollback otomatis. Migrasi Gezy-Perpus
adalah `CREATE TABLE IF NOT EXISTS` + seed `INSERT IGNORE`,
jadi kode lama umumnya tetap jalan di skema baru; bila migrasi
terakhir yang bermasalah, pulihkan database dari backup
terakhir sebelum update, lalu jalankan kode lama. Kembali ke
main sesudah perbaikan: `git checkout main && git pull`.

## Insiden umum

- **Login SSO gagal sesudah klien dijadikan confidential:**
  urutan terbalik — secret belum ada di `.env`. Isi
  `GEZYLOGIN_CLIENT_SECRET`, restart. Lihat DEPLOY §7.
- **Panel Sinkronisasi "belum dikonfigurasi":** secret kosong;
  SSO tetap jalan, sinkronisasi menunggu secret.
- **Pinjaman Paket ditolak "periode aktif tidak ditemukan":**
  sinkronisasi Directory belum jalan/term belum tersinkronisasi.
- **Notifikasi tidak muncul:** pekerjaan berkala jalan tiap jam
  dan saat server mulai; cek log `[berkala]` dan status
  pinjaman/reservasi yang bersangkutan.
