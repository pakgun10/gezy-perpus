/**
 * Otorisasi API /api/v1 (0.2.0).
 *
 * Semua rute /api/v1/* butuh sesi login yang sah dan pengguna
 * aktif; tanpa itu 401. Peran dicek per rute dengan requireRole
 * (403 bila tidak berhak):
 * - sinkronisasi + ubah peran petugas: admin saja;
 * - daftar anggota/kelas: admin, petugas, guru (murid hanya
 *   profil sendiri lewat /auth/me);
 * - sekolah, pengalih aplikasi, ringkasan beranda: semua peran.
 */

import type { RowDataPacket } from 'mysql2/promise'
import type { Role } from '../auth/gezylogin.js'
import type { SessionService } from '../auth/sessions.js'
import type { DbPool } from '../db/pool.js'
import { ForbiddenError, UnauthorizedError } from './errors.js'

export interface Principal {
	readonly id: number
	readonly role: Role
	readonly fullName: string
	readonly username: string | null
	readonly centralUserId: number | null
	readonly idpSubject: string | null
}

interface PrincipalRow extends RowDataPacket {
	id: number
	role: Role
	full_name: string
	username: string | null
	central_user_id: number | null
	idp_subject: string | null
	status: string
}

/** Pengguna sesi sekarang; 401 untuk semua kegagalan. */
export async function resolvePrincipal(
	pool: DbPool,
	sessions: SessionService,
	request: Request,
): Promise<Principal> {
	const resolved = await sessions.resolveSession(request)
	if (resolved === null) throw new UnauthorizedError('Not signed in')
	const [rows] = await pool.query<PrincipalRow[]>(
		`SELECT id, role, full_name, username, central_user_id, idp_subject, status
		 FROM users WHERE id = ?`,
		[resolved.userId],
	)
	const user = rows[0]
	if (user === undefined || user.status !== 'active') {
		throw new UnauthorizedError('Not signed in')
	}
	return {
		id: user.id,
		role: user.role,
		fullName: user.full_name,
		username: user.username,
		centralUserId: user.central_user_id,
		idpSubject: user.idp_subject,
	}
}

export function requireRole(
	principal: Principal,
	roles: readonly Role[],
	message: string,
): void {
	if (!roles.includes(principal.role)) throw new ForbiddenError(message)
}
