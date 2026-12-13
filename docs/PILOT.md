# Daftar Periksa Pilot Gezy-Perpus (satu kelas)

Pilot 0.5.0: satu kelas dulu, baru buka untuk semua. Semua
langkah di bawah dilakukan owner/petugas di VPS dan browser;
tidak ada langkah yang butuh akses VPS dari pengembang.

## Sebelum pilot

- [ ] Deploy 0.5.0 selesai (`docs/DEPLOY.md` §10), `/health`
      menjawab versi `0.5.0`, migrasi 005 terpasang.
- [ ] Sinkronisasi Directory beres: Pengaturan → Sinkronisasi
      menunjukkan "Terkonfigurasi", Simulasi diperiksa, Terapkan
      selesai tanpa Baris Gagal yang belum dipahami. Beranda
      menampilkan jumlah murid/guru/kelas yang masuk akal.
- [ ] Nama sekolah + footer di header mengikuti pusat; pengalih
      aplikasi menampilkan daftar aplikasi Directory.
- [ ] Petugas ditetapkan: admin membuka Anggota, klik
      "Jadikan petugas" untuk pustakawan. Petugas login dan
      melihat menu Katalog, Sirkulasi, Anggota, Laporan,
      Pengaturan.
- [ ] Aturan jenis koleksi diperiksa di Pengaturan: Umum
      (7/14 hari, kuota 2/5, denda Rp1.000, perpanjangan 1x) dan
      Paket (akhir semester, kuota 15, denda Rp0, tanpa
      perpanjangan) — ubah bila sekolah memutuskan lain.
- [ ] Katalog awal kelas pilot terisi (manual atau impor CSV
      Simulasi → Terapkan), setiap eksemplar berbarcode unik,
      label barcode dicetak dan ditempel.
- [ ] Kartu anggota kelas pilot dicetak dari Anggota → tombol
      "Kartu" (NIS/NIP dari sinkronisasi); murid tanpa username
      dicatat untuk dilengkapi di pusat.

## Uji alur (dengan akun petugas + satu murid pilot)

- [ ] Pinjam buku Umum: cari anggota (nama/NIS), pindai/ketik
      barcode, jatuh tempo 7 hari tampil benar.
- [ ] Pinjam buku Paket: jatuh tempo akhir semester aktif.
- [ ] Kuota: murid yang sudah memegang 2 Umum ditolak pinjam
      Umum ketiga dengan pesan jelas, tetapi tetap bisa pinjam
      Paket (kuota per jenis).
- [ ] Eksemplar yang sedang dipinjam ditolak dipinjam orang
      lain.
- [ ] Kembali tepat waktu: tanpa denda, eksemplar tersedia lagi.
- [ ] Kembali terlambat (uji dengan mengubah jatuh tempo di
      data uji, bukan data asli): denda = hari terlambat ×
      snapshot; tombol lunas dan bebaskan beralasan tercatat.
- [ ] Perpanjang sebelum jatuh tempo berhasil; perpanjang saat
      terlambat atau ada antrean reservasi ditolak.
- [ ] Reservasi: murid mereservasi judul yang eksemplarnya
      habis; saat buku kembali, reservasi jadi siap, lonceng
      murid menerima notifikasi, eksemplar ditahan 2 hari.
- [ ] Notifikasi jatuh tempo/terlambat muncul di lonceng
      (pekerjaan berkala jalan tiap jam dan saat server mulai).
- [ ] Laporan (petugas): rentang tanggal, kartu ringkasan,
      tabel aktif/terlambat/populer/per kelas/denda/koleksi,
      unduh CSV tiap laporan terbuka rapi di Excel.
- [ ] Murid dan guru tidak melihat menu Laporan dan ditolak
      API laporan (403); murid hanya melihat pinjaman sendiri.

## Selama pilot

- [ ] Satu kelas memakai sirkulasi sungguhan minimal satu
      minggu; petugas mencatat kendala (barcode tak terbaca,
      nama tak ketemu, aturan yang terasa salah).
- [ ] Cek `/health` dan log service tiap pagi
      (`docs/OPS.md`).
- [ ] Backup database harian berjalan dan berkasnya ada.

## Sesudah pilot

- [ ] Kendala ditindaklanjuti: aturan jenis koleksi disesuaikan,
      katalog dilengkapi, baru buka untuk semua kelas.
- [ ] Umumkan ke guru/wali kelas: kartu anggota, aturan pinjam
      Umum vs Paket, denda, dan reservasi dari Katalog.
