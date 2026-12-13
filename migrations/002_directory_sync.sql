-- 002_directory_sync.sql — sinkronisasi data master Directory (0.2.0).
--
-- Tabel akademik ramping untuk perpustakaan: periode aktif, kelas +
-- wali, enrolmen aktif. Mapel dan penugasan mengajar TIDAK
-- disinkronkan (tidak dipakai sirkulasi). central_id adalah id
-- baris di GezyLogin supaya sinkronisasi ulang idempoten dan ganti
-- nama di pusat memperbarui baris lokal yang sama; baris lokal murni
-- central_id-nya NULL dan tidak disentuh sinkronisasi.
--
-- users.central_role: peran pusat terakhir (admin/guru/murid),
-- dicatat sinkronisasi dan login SSO. Dipakai saat admin melepas
-- peran petugas lokal (role_override) kembali ke peran pusat —
-- tanpa kolom ini peran pusatnya tidak diketahui lagi.
--
-- FK ON DELETE RESTRICT: riwayat dipertahankan, pengguna yang
-- hilang dari pusat dinonaktifkan (users.status), tidak dihapus.
-- Enrolmen unik per murid+term: satu murid satu kelas per periode.
--
-- Idempoten: CREATE TABLE IF NOT EXISTS + ADD COLUMN IF NOT EXISTS,
-- aman dijalankan ulang dengan tangan.

ALTER TABLE users
	ADD COLUMN IF NOT EXISTS central_role ENUM('admin', 'guru', 'murid') NULL AFTER role;

CREATE TABLE IF NOT EXISTS academic_years (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	name VARCHAR(20) NOT NULL,
	starts_on DATE NOT NULL,
	ends_on DATE NOT NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	UNIQUE INDEX uk_academic_years_name (name),
	CONSTRAINT chk_academic_years_name CHECK (name REGEXP BINARY '^[0-9]{4}/[0-9]{4}$'),
	CONSTRAINT chk_academic_years_dates CHECK (starts_on < ends_on)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS terms (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	academic_year_id BIGINT UNSIGNED NOT NULL,
	central_id BIGINT UNSIGNED NULL,
	name VARCHAR(50) NOT NULL,
	starts_on DATE NOT NULL,
	ends_on DATE NOT NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	UNIQUE INDEX uk_terms_name (name),
	UNIQUE INDEX uk_terms_central_id (central_id),
	INDEX idx_terms_academic_year_id (academic_year_id),
	CONSTRAINT fk_terms_academic_year
		FOREIGN KEY (academic_year_id) REFERENCES academic_years (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT chk_terms_name CHECK (name REGEXP BINARY '^(Ganjil|Genap)-[0-9]{4}/[0-9]{4}$'),
	CONSTRAINT chk_terms_dates CHECK (starts_on < ends_on)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS classes (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	term_id BIGINT UNSIGNED NOT NULL,
	central_id BIGINT UNSIGNED NULL,
	name VARCHAR(20) NOT NULL,
	grade_level TINYINT UNSIGNED NOT NULL,
	homeroom_teacher_id BIGINT UNSIGNED NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	UNIQUE INDEX uk_classes_central_id (central_id),
	UNIQUE INDEX uk_classes_term_name (term_id, name),
	INDEX idx_classes_term_id (term_id),
	INDEX idx_classes_homeroom_teacher_id (homeroom_teacher_id),
	CONSTRAINT fk_classes_term
		FOREIGN KEY (term_id) REFERENCES terms (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_classes_homeroom_teacher
		FOREIGN KEY (homeroom_teacher_id) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT chk_classes_grade_level CHECK (grade_level BETWEEN 1 AND 12)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS enrollments (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	student_id BIGINT UNSIGNED NOT NULL,
	class_id BIGINT UNSIGNED NOT NULL,
	term_id BIGINT UNSIGNED NOT NULL,
	central_id BIGINT UNSIGNED NULL,
	status ENUM('active', 'moved') NOT NULL DEFAULT 'active',
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	UNIQUE INDEX uk_enrollments_central_id (central_id),
	UNIQUE INDEX uk_enrollments_student_term (student_id, term_id),
	INDEX idx_enrollments_class_id (class_id),
	INDEX idx_enrollments_term_id (term_id),
	CONSTRAINT fk_enrollments_student
		FOREIGN KEY (student_id) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_enrollments_class
		FOREIGN KEY (class_id) REFERENCES classes (id)
		ON DELETE RESTRICT ON UPDATE CASCADE,
	CONSTRAINT fk_enrollments_term
		FOREIGN KEY (term_id) REFERENCES terms (id)
		ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
