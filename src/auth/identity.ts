/**
 * Pemetaan klaim GezyLogin ke baris users lokal (JIT).
 *
 * Baris hanya pemetaan identitas, tanpa kata sandi. Login ulang
 * memperbarui nama/username/sekolah dari klaim terbaru dan peran
 * mengikuti peran efektif pusat (0.8.0): app_admin berlingkup
 * Gezy-Perpus naik admin, lingkup dicabut turun kembali ke peran
 * lokal yang dipin (flag petugas utuh) dan sesi lamanya dicabut.
 * Status tidak pernah disentuh: pengguna nonaktif tidak bisa
 * mengaktifkan diri dengan login lagi. Email tidak diisi dari
 * pusat (tidak ada klaim email).
 */

import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { DbPool } from '../db/pool.js'
import {
	effectiveLocalRole,
	type GezyLoginClaims,
	GezyLoginError,
	mapGezyLoginRoles,
	type Role,
} from './gezylogin.js'

interface UserRow extends RowDataPacket {
	id: number
	role: Role
	role_override: number
	role_override_role: Role | null
	status: 'active' | 'deactivated'
	username: string | null
}

export async function findUserBySubject(
	pool: DbPool,
	subject: string,
): Promise<UserRow | null> {
	const [rows] = await pool.query<UserRow[]>(
		'SELECT id, role, role_override, role_override_role, status, username FROM users WHERE idp_subject = ?',
		[subject],
	)
	return rows[0] ?? null
}

export async function upsertUserFromClaims(
	pool: DbPool,
	claims: GezyLoginClaims,
): Promise<{ id: number; role: Role }> {
	const centralRole = mapGezyLoginRoles(claims.roles)
	const centralId = /^\d+$/.test(claims.sub) ? Number(claims.sub) : null
	const existing = await findUserBySubject(pool, claims.sub)
	if (existing !== null && existing.status === 'deactivated') {
		throw new GezyLoginError('account is deactivated')
	}

	// Username unik lokal: bila sudah dipakai akun lain, jangan
	// tabrak — username lokal lama dipertahankan (atau kosong).
	let username: string | null = claims.username ?? null
	if (username !== null) {
		const [owners] = await pool.query<UserRow[]>(
			'SELECT id FROM users WHERE username = ?',
			[username],
		)
		if (owners[0] !== undefined && owners[0].id !== existing?.id) {
			username = existing?.username ?? null
		}
	}

	if (existing === null) {
		const [result] = await pool.query<ResultSetHeader>(
			`INSERT INTO users
				(idp_subject, central_user_id, full_name, username, school, role, central_role, status)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
			[
				claims.sub,
				centralId,
				claims.name,
				username,
				claims.school ?? null,
				centralRole,
				centralRole,
			],
		)
		return { id: result.insertId, role: centralRole }
	}

	let effectiveRole = effectiveLocalRole(
		centralRole as 'admin' | 'guru' | 'murid',
		existing.role_override === 1,
		existing.role_override_role,
		existing.role,
	)
	// Penjaga admin aktif terakhir: penurunan lewat login SSO tidak
	// boleh mengosongkan admin; peran admin dipertahankan sampai
	// ada admin aktif lain (sinkronisasi mencatat keadaannya).
	if (existing.role === 'admin' && effectiveRole !== 'admin') {
		const [others] = await pool.query<(RowDataPacket & { total: number })[]>(
			"SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND status = 'active' AND id <> ?",
			[existing.id],
		)
		if (Number(others[0]?.total ?? 0) === 0) effectiveRole = 'admin'
	}
	await pool.query(
		`UPDATE users
		 SET central_user_id = COALESCE(central_user_id, ?),
		     full_name = ?, username = ?, school = ?, role = ?,
		     central_role = ?
		 WHERE id = ?`,
		[
			centralId,
			claims.name,
			username,
			claims.school ?? null,
			effectiveRole,
			centralRole,
			existing.id,
		],
	)
	if (existing.role === 'admin' && effectiveRole !== 'admin') {
		// Turun dari admin: sesi lama dicabut, hak admin tidak boleh
		// hidup terus sesudah lingkup/peran pusat dicabut. Sesi login
		// ini dibuat sesudahnya oleh pemanggil.
		await pool.query('DELETE FROM sessions WHERE user_id = ?', [existing.id])
	}
	return { id: existing.id, role: effectiveRole }
}
