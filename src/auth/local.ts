/**
 * Login lokal username + kata sandi (0.7.0, paket mandiri).
 *
 * Hash argon2id bawaan Bun (`Bun.password`), pola keluarga Gezy;
 * tidak ada dependensi baru. Akun lokal murni idp_subject-nya
 * NULL dan central_user_id NULL, jadi sinkronisasi Directory
 * tidak menyentuhnya. Akun hasil sinkronisasi/JIT bisa diberi
 * kata sandi lokal oleh admin (reset sandi) tanpa mengubah
 * identitas pusatnya — login SSO tetap jalan seperti semula.
 *
 * Seed admin awal: bila tabel users benar-benar kosong, dibuat
 * admin/admin123 dengan must_change_password=1 (pola GezyPiket).
 * Di instalasi terintegrasi yang sudah berisi pengguna seed ini
 * tidak pernah jalan.
 */

import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { DbPool } from '../db/pool.js'
import type { Role } from './gezylogin.js'

export const SEED_ADMIN_USERNAME = 'admin'
export const SEED_ADMIN_PASSWORD = 'admin123'
export const MIN_PASSWORD_LENGTH = 8

export async function hashPassword(password: string): Promise<string> {
	return Bun.password.hash(password, { algorithm: 'argon2id' })
}

export async function verifyPassword(
	password: string,
	hash: string,
): Promise<boolean> {
	try {
		return await Bun.password.verify(password, hash)
	} catch {
		return false
	}
}

export interface LocalLoginUser {
	readonly id: number
	readonly fullName: string
	readonly username: string
	readonly role: Role
	readonly mustChangePassword: boolean
}

interface LocalUserRow extends RowDataPacket {
	id: number
	full_name: string
	username: string | null
	role: Role
	status: string
	password_hash: string | null
	must_change_password: number
}

/** Buat admin awal bila belum ada pengguna sama sekali. */
export async function ensureSeedAdmin(pool: DbPool): Promise<boolean> {
	const [rows] = await pool.query<(RowDataPacket & { total: number })[]>(
		'SELECT COUNT(*) AS total FROM users',
	)
	if (Number(rows[0]?.total ?? 0) > 0) return false
	await pool.query<ResultSetHeader>(
		`INSERT INTO users
			(idp_subject, central_user_id, full_name, username, password_hash,
			 must_change_password, role, role_override, status)
		 VALUES (NULL, NULL, 'Administrator', ?, ?, 1, 'admin', 1, 'active')`,
		[SEED_ADMIN_USERNAME, await hashPassword(SEED_ADMIN_PASSWORD)],
	)
	console.log(
		`[standalone] admin awal dibuat: ${SEED_ADMIN_USERNAME} / ${SEED_ADMIN_PASSWORD} (wajib ganti sandi saat login pertama)`,
	)
	return true
}

/**
 * Periksa login lokal. Null untuk semua kegagalan (username tidak
 * ada, belum punya sandi lokal, sandi salah, akun nonaktif) —
 * pesan ke pengguna dibuat seragam di rute supaya tidak membocor
 * username mana yang ada.
 */
export async function authenticateLocal(
	pool: DbPool,
	username: string,
	password: string,
): Promise<LocalLoginUser | null> {
	const [rows] = await pool.query<LocalUserRow[]>(
		`SELECT id, full_name, username, role, status, password_hash,
		        must_change_password
		 FROM users WHERE username = ?`,
		[username],
	)
	const user = rows[0]
	if (
		user === undefined ||
		user.status !== 'active' ||
		user.password_hash === null ||
		user.password_hash === ''
	) {
		return null
	}
	if (!(await verifyPassword(password, user.password_hash))) return null
	return {
		id: user.id,
		fullName: user.full_name,
		username: user.username ?? username,
		role: user.role,
		mustChangePassword: Number(user.must_change_password) === 1,
	}
}

/** Ganti sandi sendiri; sandi lama wajib cocok. */
export async function changeOwnPassword(
	pool: DbPool,
	userId: number,
	currentPassword: string,
	newPassword: string,
): Promise<boolean> {
	const [rows] = await pool.query<LocalUserRow[]>(
		'SELECT id, password_hash FROM users WHERE id = ?',
		[userId],
	)
	const user = rows[0]
	if (user === undefined || !user.password_hash) return false
	if (!(await verifyPassword(currentPassword, user.password_hash))) return false
	await pool.query(
		'UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?',
		[await hashPassword(newPassword), userId],
	)
	return true
}
