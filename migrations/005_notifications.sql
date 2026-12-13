-- 005_notifications.sql — notifikasi dalam aplikasi 0.5.0.
--
-- dedup_key unik mencegah notifikasi dobel: pekerjaan berkala
-- (src/jobs/periodic.ts) memakai kunci
-- "<type>:loan:<id>:<tanggal Jakarta>" atau
-- "<type>:reservation:<id>:<tanggal Jakarta>" dan INSERT IGNORE,
-- jadi menjalankan pekerjaan berkali-kali dalam sehari aman.
--
-- FK ON DELETE RESTRICT mengikuti pola sirkulasi: riwayat
-- notifikasi tidak ikut terhapus diam-diam.
--
-- Idempoten: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS notifications (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	user_id BIGINT UNSIGNED NOT NULL,
	type ENUM('jatuh_tempo', 'terlambat', 'reservasi_siap') NOT NULL,
	title VARCHAR(191) NOT NULL,
	body VARCHAR(500) NOT NULL,
	loan_id BIGINT UNSIGNED NULL,
	reservation_id BIGINT UNSIGNED NULL,
	dedup_key VARCHAR(191) NOT NULL,
	is_read BOOLEAN NOT NULL DEFAULT 0,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	read_at TIMESTAMP NULL,
	PRIMARY KEY (id),
	UNIQUE INDEX uk_notifications_dedup (dedup_key),
	INDEX idx_notifications_user_read (user_id, is_read, created_at),
	CONSTRAINT fk_notifications_user
		FOREIGN KEY (user_id) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_notifications_loan
		FOREIGN KEY (loan_id) REFERENCES loans (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_notifications_reservation
		FOREIGN KEY (reservation_id) REFERENCES reservations (id)
		ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
