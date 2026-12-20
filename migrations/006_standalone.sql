-- 006_standalone.sql — paket mandiri (0.7.0).
--
-- Login lokal + CRUD anggota/kelas lokal supaya Gezy-Perpus bisa
-- dipakai sekolah tanpa GezyLogin, tanpa mengubah mode
-- terintegrasi:
-- - users.password_hash: hash argon2id kata sandi lokal, NULL =
--   akun hanya SSO (semua baris lama). must_change_password=1
--   memaksa ganti sandi saat login lokal berikutnya (admin awal
--   dan hasil reset sandi admin).
-- - users.idp_subject menjadi NULLable: akun lokal murni tidak
--   punya sub pusat. Indeks unik tetap ada; MariaDB mengizinkan
--   banyak NULL pada indeks unik, jadi akun lokal tidak bentrok.
--   Baris hasil sinkronisasi/JIT tetap terisi seperti semula.
--
-- Aditif dan aman untuk DB live: kolom baru nullable/berdefault,
-- tidak ada data lama yang diubah. Idempoten: ADD COLUMN IF NOT
-- EXISTS; MODIFY ke NULL aman dijalankan ulang.

ALTER TABLE users
	ADD COLUMN IF NOT EXISTS password_hash VARCHAR(255) NULL AFTER username;

ALTER TABLE users
	ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT 0 AFTER password_hash;

ALTER TABLE users
	MODIFY idp_subject VARCHAR(191) NULL;
