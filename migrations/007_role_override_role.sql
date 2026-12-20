-- 007_role_override_role.sql — naik/turun app_admin (0.8.0).
--
-- users.role_override_role: peran lokal yang dipin admin (flag
-- petugas atau ubah peran lokal 0.7.0), disimpan terpisah dari
-- users.role yang kini bisa menjadi 'admin' titipan app_admin
-- berlingkup Gezy-Perpus. Lingkup dicabut -> peran lokal kembali
-- ke pin ini, flag petugas tidak hilang selama jadi admin.
-- Backfill baris lama: pin = peran saat ini. Aditif, idempoten
-- (ADD COLUMN IF NOT EXISTS; backfill hanya mengisi yang kosong).

ALTER TABLE users
	ADD COLUMN IF NOT EXISTS role_override_role VARCHAR(20) NULL AFTER role_override;

UPDATE users
	SET role_override_role = role
	WHERE role_override = 1 AND role_override_role IS NULL;
