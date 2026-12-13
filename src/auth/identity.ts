/**
 * Pemetaan klaim GezyLogin ke baris users lokal (JIT).
 *
 * Baris hanya pemetaan identitas, tanpa kata sandi. Login ulang
 * memperbarui nama/username/sekolah dari klaim terbaru dan peran
 * dari pemetaan pusat — KECUALI role_override=1 (peran lokal,
 * mis. petugas, tidak ditimpa). Status tidak pernah disentuh:
 * pengguna nonaktif tidak bisa mengaktifkan diri dengan login lagi.
 * Email tidak diisi dari pusat (tidak ada klaim email).
 */

import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { DbPool } from '../db/pool.js'
import {
	type GezyLoginClaims,
	GezyLoginError,
	mapGezyLoginRoles,
	type Role,
} from './gezylogin.js'

interface UserRow extends RowDataPacket {
	id: number
	role: Role
	role_override: number
	status: 'active' | 'deactivated'
	username: string | null
}

export async function findUserBySubject(
	pool: DbPool,
	subject: string,
): Promise<UserRow | null> {
	const [rows] = await pool.query<UserRow[]>(
		'SELECT id, role, role_override, status, username FROM users WHERE idp_subject = ?',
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

	const effectiveRole =
		existing.role_override === 1 ? existing.role : centralRole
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
	return { id: existing.id, role: effectiveRole }
}
