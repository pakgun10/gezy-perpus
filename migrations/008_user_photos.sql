-- 008_user_photos.sql — foto profil pengguna pusat (0.10.0).
--
-- GezyLogin adalah rumah utama foto keluarga Gezy (1.45.0): berkas
-- WebP maks 200 KB disimpan privat di pusat, Directory mengirim
-- penanda has_photo + photo_updated_at di daftar guru/murid/staf
-- dan berkasnya lewat GET /api/directory/users/:sub/photo (klien
-- confidential directory:read). Gezy-Perpus menyimpan SALINAN lokal di
-- tabel ini supaya bulatan foto header tetap tampil saat pusat
-- sesaat tidak terjangkau dan tidak ada permintaan foto lintas
-- aplikasi dari browser.
--
-- source membedakan asal foto: 'pusat' = salinan GezyLogin (boleh
-- diperbarui/dihapus mengikuti pusat), 'lokal' = foto yang diatur
-- di Gezy-Perpus sendiri (belum ada UI-nya; kolom disiapkan supaya
-- aturan "foto lokal lama tidak ditimpa diam-diam sebelum pengguna
-- mengatur foto di pusat" bisa ditegakkan sejak sekarang).
-- central_updated_at = photo_updated_at pusat terakhir yang
-- disalin; picture_ref = nilai klaim picture SSO terakhir yang
-- disalin. Keduanya penanda versi supaya sinkronisasi/login tidak
-- mengunduh ulang foto yang sama.
--
-- Tabel terpisah dari users supaya SELECT * users pada snapshot
-- sinkronisasi tidak ikut memuat blob foto semua pengguna.
-- Idempoten: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS user_photos (
	user_id BIGINT UNSIGNED NOT NULL,
	data MEDIUMBLOB NOT NULL,
	mime VARCHAR(64) NOT NULL,
	source ENUM('pusat', 'lokal') NOT NULL DEFAULT 'pusat',
	central_updated_at VARCHAR(64) NULL,
	picture_ref VARCHAR(512) NULL,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (user_id),
	CONSTRAINT fk_user_photos_user
		FOREIGN KEY (user_id) REFERENCES users (id)
		ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
