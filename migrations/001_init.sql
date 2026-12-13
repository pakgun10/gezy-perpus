-- 001_init.sql — fondasi Gezy-Perpus 0.1.0.
--
-- users: pemetaan identitas GezyLogin, TANPA kata sandi lokal.
-- idp_subject (sub pusat) adalah kunci identitas; central_user_id
-- menandai baris hasil sinkronisasi Directory (0.2.0) supaya yang
-- hilang dari pusat bisa dinonaktifkan tanpa menyentuh akun lokal
-- murni. role_override=1 berarti peran ditetapkan admin lokal
-- (mis. petugas) dan tidak ditimpa login/sinkronisasi.
-- email nullable: GezyLogin tidak mengirim klaim email.
--
-- sessions: sesi server-side, cookie hanya berisi id acak; token
-- tersimpan terenkripsi AES-256-GCM (src/auth/sessions.ts).
-- login_states: state OIDC sekali pakai, terikat cookie browser.
-- app_settings: cache nilai pusat (nama sekolah, teks footer).
-- sync_runs: riwayat sinkronisasi Directory (dipakai 0.2.0).
--
-- Idempoten: CREATE TABLE IF NOT EXISTS, aman dijalankan ulang.

CREATE TABLE IF NOT EXISTS users (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	idp_subject VARCHAR(191) NOT NULL,
	central_user_id BIGINT UNSIGNED NULL,
	full_name VARCHAR(191) NOT NULL,
	username VARCHAR(100) NULL,
	email VARCHAR(191) NULL,
	phone VARCHAR(32) NULL,
	school VARCHAR(191) NULL,
	role ENUM('admin', 'petugas', 'guru', 'murid') NOT NULL DEFAULT 'murid',
	role_override BOOLEAN NOT NULL DEFAULT 0,
	status ENUM('active', 'deactivated') NOT NULL DEFAULT 'active',
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	UNIQUE INDEX uk_users_idp_subject (idp_subject),
	UNIQUE INDEX uk_users_central_user_id (central_user_id),
	UNIQUE INDEX uk_users_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
	id CHAR(64) NOT NULL,
	user_id BIGINT UNSIGNED NOT NULL,
	refresh_token_enc TEXT NOT NULL,
	access_token_enc TEXT NOT NULL,
	access_token_expires_at TIMESTAMP NULL,
	expires_at TIMESTAMP NOT NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	PRIMARY KEY (id),
	INDEX idx_sessions_user_id (user_id),
	INDEX idx_sessions_expires_at (expires_at),
	CONSTRAINT fk_sessions_user
		FOREIGN KEY (user_id) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS login_states (
	state CHAR(43) NOT NULL,
	code_verifier VARCHAR(128) NOT NULL,
	nonce CHAR(43) NOT NULL,
	redirect_after VARCHAR(500) NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	expires_at TIMESTAMP NOT NULL,
	PRIMARY KEY (state),
	INDEX idx_login_states_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS app_settings (
	setting_key VARCHAR(64) NOT NULL,
	setting_value TEXT NOT NULL,
	updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (setting_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sync_runs (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	mode ENUM('simulasi', 'terapkan') NOT NULL,
	status ENUM('berjalan', 'selesai', 'gagal') NOT NULL DEFAULT 'berjalan',
	started_by BIGINT UNSIGNED NULL,
	counts JSON NULL,
	errors JSON NULL,
	catatan JSON NULL,
	started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	finished_at TIMESTAMP NULL,
	PRIMARY KEY (id),
	INDEX idx_sync_runs_started_at (started_at),
	CONSTRAINT fk_sync_runs_started_by
		FOREIGN KEY (started_by) REFERENCES users (id)
		ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
