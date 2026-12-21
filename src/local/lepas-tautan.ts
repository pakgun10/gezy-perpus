/**
 * Lepas tautan SSO pengguna lokal (0.9.3).
 *
 * Membetulkan Baris Gagal sinkronisasi "sudah tertaut ke akun
 * GezyLogin lain": baris lokal yang salah tertaut dilepas dari
 * akun pusatnya, lalu sinkronisasi berikutnya menautkannya ke
 * akun pusat yang benar lewat pencocokan username/NIS. Pola
 * GezyDafnil 1.1.3/1.1.4.
 *
 * Yang dilepas ketiganya sekaligus — central_user_id,
 * idp_subject, dan central_role. Melepas central_user_id saja
 * tidak cukup di Gezy-Perpus: sinkronisasi mencocokkan juga
 * lewat idp_subject dan login SSO JIT mencari baris lewat
 * idp_subject, jadi tautan lama akan hidup lagi. Peran lokal
 * tidak diubah, kecuali pin lokal (role_override_role, mis.
 * flag petugas) berlaku lagi menggantikan peran titipan
 * app_admin yang sumbernya baru saja dilepas.
 *
 * Sesi pengguna yang dilepas dicabut. Jejak audit disimpan di
 * app_settings (kunci lepas_tautan_sso_log, JSON, 100 entri
 * terakhir) — tanpa migrasi, dan admin bisa membacanya di
 * halaman Anggota. Tetap boleh saat master baca-saja, seperti
 * reset sandi/aktif-nonaktif (tuas darurat admin; penegakan di
 * rute, src/http/local-routes.ts).
 */

import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { Role } from '../auth/gezylogin.js'
import type { DbPool } from '../db/pool.js'
import { ConflictError, NotFoundError } from '../http/errors.js'

export const LEPAS_TAUTAN_LOG_KEY = 'lepas_tautan_sso_log'
const LOG_MAX_ENTRIES = 100

export interface LepasTautanLogEntry {
	readonly at: string
	readonly actorId: number
	readonly actorName: string
	readonly actorUsername: string | null
	readonly userId: number
	readonly fullName: string
	readonly username: string | null
	readonly centralUserId: number | null
	readonly idpSubject: string | null
	readonly roleBefore: Role
	readonly roleAfter: Role
}

interface UserLinkRow extends RowDataPacket {
	id: number
	full_name: string
	username: string | null
	role: Role
	role_override: number
	role_override_role: Role | null
	central_user_id: number | null
	idp_subject: string | null
	central_role: string | null
}

function parseLog(value: unknown): LepasTautanLogEntry[] {
	if (typeof value !== 'string' || value.trim() === '') return []
	try {
		const parsed: unknown = JSON.parse(value)
		return Array.isArray(parsed) ? (parsed as LepasTautanLogEntry[]) : []
	} catch {
		return []
	}
}

/** Entri log lepas tautan terbaru dulu; kosong bila belum pernah. */
export async function listLepasTautanLog(
	pool: DbPool,
	limit = 20,
): Promise<LepasTautanLogEntry[]> {
	const [rows] = await pool.query<
		(RowDataPacket & { setting_value: string })[]
	>('SELECT setting_value FROM app_settings WHERE setting_key = ?', [
		LEPAS_TAUTAN_LOG_KEY,
	])
	return parseLog(rows[0]?.setting_value).slice(0, limit)
}

async function appendLog(
	pool: DbPool,
	entry: LepasTautanLogEntry,
): Promise<void> {
	const lama = await listLepasTautanLog(pool, LOG_MAX_ENTRIES)
	const entries = [entry, ...lama].slice(0, LOG_MAX_ENTRIES)
	await pool.query(
		`INSERT INTO app_settings (setting_key, setting_value)
		 VALUES (?, ?)
		 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
		[LEPAS_TAUTAN_LOG_KEY, JSON.stringify(entries)],
	)
}

export interface LepasTautanActor {
	readonly id: number
	readonly fullName: string
	readonly username: string | null
}

export interface LepasTautanResult {
	readonly id: number
	readonly fullName: string
	readonly username: string | null
	readonly centralUserIdLama: number | null
	readonly pesan: string
}

/**
 * Lepas tautan GezyLogin satu pengguna lokal. Admin-only di
 * rute; di sini dijaga: tidak ditemukan 404, tidak tertaut 409,
 * akun sendiri 409 (sesi sendiri ikut tercabut dan tanpa sandi
 * lokal admin bisa terkunci keluar sebelum sinkronisasi
 * menautkan ulang), tautan berubah di tengah jalan 409.
 */
export async function lepasTautanSso(
	pool: DbPool,
	actor: LepasTautanActor,
	id: number,
): Promise<LepasTautanResult> {
	if (id === actor.id) {
		throw new ConflictError(
			'Tidak bisa melepas tautan akun sendiri; minta admin lain yang melepasnya supaya tidak terkunci keluar.',
		)
	}
	const [rows] = await pool.query<UserLinkRow[]>(
		`SELECT id, full_name, username, role, role_override,
			role_override_role, central_user_id, idp_subject, central_role
		 FROM users WHERE id = ?`,
		[id],
	)
	const row = rows[0]
	if (row === undefined) throw new NotFoundError('Anggota tidak ditemukan')
	const centralLama =
		row.central_user_id === null ? null : Number(row.central_user_id)
	const subjectLama = row.idp_subject
	if (centralLama === null && (subjectLama === null || subjectLama === '')) {
		throw new ConflictError(
			`${row.full_name} (${row.username ?? 'tanpa username'}) tidak tertaut ke GezyLogin.`,
		)
	}
	// Pin lokal berlaku lagi; tanpa pin peran lokal apa adanya
	// (admin titipan app_admin menjadi admin lokal biasa).
	const roleAfter: Role =
		Number(row.role_override) === 1 && row.role_override_role !== null
			? row.role_override_role
			: row.role
	const [result] = await pool.query<ResultSetHeader>(
		`UPDATE users
		 SET central_user_id = NULL, idp_subject = NULL,
		     central_role = NULL, role = ?
		 WHERE id = ? AND central_user_id <=> ? AND idp_subject <=> ?`,
		[roleAfter, id, centralLama, subjectLama],
	)
	if (result.affectedRows !== 1) {
		throw new ConflictError(
			'Tautan anggota itu baru saja berubah. Muat ulang daftar anggota.',
		)
	}
	await pool.query('DELETE FROM sessions WHERE user_id = ?', [id])
	const entry: LepasTautanLogEntry = {
		at: new Date().toISOString(),
		actorId: actor.id,
		actorName: actor.fullName,
		actorUsername: actor.username,
		userId: id,
		fullName: row.full_name,
		username: row.username,
		centralUserId: centralLama,
		idpSubject: subjectLama,
		roleBefore: row.role,
		roleAfter,
	}
	try {
		await appendLog(pool, entry)
	} catch (error) {
		// Tautan sudah terlepas dan sesi tercabut; kegagalan catat
		// log tidak boleh dilaporkan seolah pelepasan gagal.
		console.error(
			`[lepas-tautan] gagal mencatat log audit untuk user ${id}:`,
			error,
		)
	}
	const akunPusat =
		centralLama !== null
			? `akun pusat #${centralLama}`
			: `sub pusat ${subjectLama}`
	return {
		id,
		fullName: row.full_name,
		username: row.username,
		centralUserIdLama: centralLama,
		pesan:
			`Tautan GezyLogin ${row.full_name} (${row.username ?? 'tanpa username'}, ${akunPusat}) dilepas dan sesinya dicabut. ` +
			'Jalankan Terapkan Sinkronisasi di Pengaturan untuk menautkannya ke akun pusat yang benar, ' +
			'sebelum yang bersangkutan login SSO lagi.',
	}
}
