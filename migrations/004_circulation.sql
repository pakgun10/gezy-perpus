-- 004_circulation.sql — sirkulasi Gezy-Perpus 0.4.0.
--
-- Pinjaman mengacu eksemplar (copies), bukan judul: satu
-- eksemplar satu pinjaman aktif, dijaga transaksi
-- SELECT ... FOR UPDATE pada baris eksemplar di aplikasi.
-- fine_per_day_snapshot membekukan denda jenis koleksi saat
-- dipinjam (keputusan owner: mengubah aturan tidak mengubah
-- denda pinjaman berjalan; snapshot Rp0 tetap Rp0).
-- fine_amount dihitung saat kembali dan tercatat permanen;
-- lunas/dibebaskan dicatat siapa + kapan (+ catatan bebas).
--
-- Reservasi per judul (books): antrean menunggu -> siap (eksemplar
-- tertentu ditahan, ready_until) -> selesai/batal. Satu anggota
-- satu reservasi aktif per judul dijaga logika aplikasi dalam
-- transaksi (indeks unik parsial tidak ada di MariaDB).
--
-- FK ON DELETE RESTRICT: riwayat sirkulasi tidak ikut terhapus
-- saat buku/eksemplar/anggota dihapus — penghapusan yang masih
-- punya riwayat akan ditolak database, itu disengaja.
--
-- Idempoten: CREATE TABLE IF NOT EXISTS, aman dijalankan ulang.

CREATE TABLE IF NOT EXISTS loans (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	copy_id BIGINT UNSIGNED NOT NULL,
	member_id BIGINT UNSIGNED NOT NULL,
	borrowed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	due_at TIMESTAMP NOT NULL,
	returned_at TIMESTAMP NULL,
	renewals_used INT UNSIGNED NOT NULL DEFAULT 0,
	fine_per_day_snapshot INT UNSIGNED NOT NULL DEFAULT 0,
	fine_amount INT UNSIGNED NULL,
	fine_paid_at TIMESTAMP NULL,
	fine_paid_by BIGINT UNSIGNED NULL,
	fine_waived_at TIMESTAMP NULL,
	fine_waived_by BIGINT UNSIGNED NULL,
	fine_waive_note VARCHAR(255) NULL,
	status ENUM('aktif', 'kembali') NOT NULL DEFAULT 'aktif',
	created_by BIGINT UNSIGNED NOT NULL,
	returned_by BIGINT UNSIGNED NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	INDEX idx_loans_member_status (member_id, status),
	INDEX idx_loans_copy_status (copy_id, status),
	INDEX idx_loans_due_at (due_at),
	INDEX idx_loans_status_due (status, due_at),
	CONSTRAINT fk_loans_copy
		FOREIGN KEY (copy_id) REFERENCES copies (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_loans_member
		FOREIGN KEY (member_id) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_loans_created_by
		FOREIGN KEY (created_by) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_loans_returned_by
		FOREIGN KEY (returned_by) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_loans_fine_paid_by
		FOREIGN KEY (fine_paid_by) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_loans_fine_waived_by
		FOREIGN KEY (fine_waived_by) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT chk_loans_returned CHECK (
		(status = 'aktif' AND returned_at IS NULL)
		OR (status = 'kembali' AND returned_at IS NOT NULL)
	),
	CONSTRAINT chk_loans_fine_settled CHECK (
		fine_paid_at IS NULL OR fine_waived_at IS NULL
	)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS reservations (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	book_id BIGINT UNSIGNED NOT NULL,
	member_id BIGINT UNSIGNED NOT NULL,
	reserved_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	status ENUM('menunggu', 'siap', 'selesai', 'batal') NOT NULL DEFAULT 'menunggu',
	ready_copy_id BIGINT UNSIGNED NULL,
	ready_until TIMESTAMP NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	INDEX idx_reservations_book_status (book_id, status, reserved_at),
	INDEX idx_reservations_member_status (member_id, status),
	INDEX idx_reservations_ready_copy (ready_copy_id),
	CONSTRAINT fk_reservations_book
		FOREIGN KEY (book_id) REFERENCES books (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_reservations_member
		FOREIGN KEY (member_id) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_reservations_ready_copy
		FOREIGN KEY (ready_copy_id) REFERENCES copies (id)
		ON DELETE RESTRICT ON UPDATE CASCADE
	-- Tanpa CHECK atas ready_copy_id: MariaDB menolak CHECK yang
	-- merujuk kolom FK (MDEV-25437). Aturan 'siap wajib ada
	-- ready_copy_id' dijaga logika layanan dalam transaksi.
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
