-- 003_catalog.sql — katalog Gezy-Perpus 0.3.0.
--
-- Aturan pinjam per JENIS KOLEKSI (keputusan owner 2026-12-13):
-- tiap jenis punya lama pinjam murid/staf (atau jatuh tempo akhir
-- semester aktif untuk buku paket), kuota per peran (dihitung per
-- jenis), denda per hari (boleh Rp0), dan batas perpanjangan.
-- Jenis dibuat/diubah petugas/admin di Pengaturan; dua bawaan
-- di-seed di bawah: Umum dan Paket.
--
-- Stok TIDAK disimpan sebagai angka manual: jumlah eksemplar dan
-- yang tersedia diturunkan dari tabel copies. Barcode unik per
-- eksemplar. Kondisi rusak/hilang tidak dihitung tersedia.
--
-- Idempoten: CREATE TABLE IF NOT EXISTS + INSERT IGNORE seed,
-- aman dijalankan ulang dengan tangan. Seed tidak menimpa aturan
-- yang sudah diubah petugas/admin.

CREATE TABLE IF NOT EXISTS collection_types (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	code VARCHAR(50) NOT NULL,
	name VARCHAR(100) NOT NULL,
	loan_days_student INT UNSIGNED NULL,
	loan_days_staff INT UNSIGNED NULL,
	loan_until_term_end BOOLEAN NOT NULL DEFAULT 0,
	quota_student INT UNSIGNED NOT NULL DEFAULT 0,
	quota_staff INT UNSIGNED NOT NULL DEFAULT 0,
	fine_per_day INT UNSIGNED NOT NULL DEFAULT 0,
	max_renewals INT UNSIGNED NOT NULL DEFAULT 0,
	is_active BOOLEAN NOT NULL DEFAULT 1,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	UNIQUE INDEX uk_collection_types_code (code),
	CONSTRAINT chk_collection_types_loan_days CHECK (
		loan_until_term_end = 1
		OR (loan_days_student > 0 AND loan_days_staff > 0)
	)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO collection_types
	(code, name, loan_days_student, loan_days_staff, loan_until_term_end,
	 quota_student, quota_staff, fine_per_day, max_renewals, is_active)
VALUES
	('umum', 'Umum', 7, 14, 0, 2, 5, 1000, 1, 1),
	('paket', 'Paket', NULL, NULL, 1, 15, 15, 0, 0, 1);

CREATE TABLE IF NOT EXISTS categories (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	name VARCHAR(100) NOT NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	UNIQUE INDEX uk_categories_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS books (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	title VARCHAR(255) NOT NULL,
	author VARCHAR(191) NULL,
	publisher VARCHAR(191) NULL,
	year SMALLINT UNSIGNED NULL,
	edition VARCHAR(50) NULL,
	isbn VARCHAR(20) NULL,
	category_id BIGINT UNSIGNED NULL,
	collection_type_id BIGINT UNSIGNED NOT NULL,
	shelf_location VARCHAR(100) NULL,
	description TEXT NULL,
	cover_url VARCHAR(500) NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	INDEX idx_books_title (title),
	INDEX idx_books_author (author),
	INDEX idx_books_isbn (isbn),
	INDEX idx_books_category_id (category_id),
	INDEX idx_books_collection_type_id (collection_type_id),
	CONSTRAINT fk_books_category
		FOREIGN KEY (category_id) REFERENCES categories (id)
		ON DELETE SET NULL ON UPDATE CASCADE,
	CONSTRAINT fk_books_collection_type
		FOREIGN KEY (collection_type_id) REFERENCES collection_types (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT chk_books_year CHECK (year IS NULL OR year BETWEEN 1000 AND 2100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS copies (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	book_id BIGINT UNSIGNED NOT NULL,
	barcode VARCHAR(64) NOT NULL,
	`condition` ENUM('baik', 'rusak', 'hilang') NOT NULL DEFAULT 'baik',
	status ENUM('tersedia', 'dipinjam', 'direservasi') NOT NULL DEFAULT 'tersedia',
	acquired_at DATE NULL,
	notes VARCHAR(255) NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	UNIQUE INDEX uk_copies_barcode (barcode),
	INDEX idx_copies_book_id (book_id),
	INDEX idx_copies_status (status),
	CONSTRAINT fk_copies_book
		FOREIGN KEY (book_id) REFERENCES books (id)
		ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
