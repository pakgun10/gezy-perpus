/**
 * CRUD anggota + kelas lokal dan impor CSV anggota (0.7.0,
 * paket mandiri).
 *
 * Di mode terintegrasi fungsi-fungsi ini hanya boleh jalan saat
 * saklar kelola lokal GezyLogin Aktif (penegakan di rute,
 * src/http/local-routes.ts); di mode mandiri saklar selalu Aktif
 * karena tidak pernah ada nilai false dari pusat.
 *
 * Kelas lokal hidup di periode (term) terbaru; bila belum ada
 * periode sama sekali (instalasi mandiri baru) periode tahun
 * ajaran berjalan dibuat otomatis, dan term lokal yang sudah
 * berakhir digulirkan ke term kalender berikutnya lengkap
 * dengan salinan kelas + enrolmen aktifnya (0.9.0) supaya buku
 * Paket tidak mati sesudah term pertama berakhir. Kelas hasil sinkronisasi
 * (central_id terisi) tidak diubah/dihapus lokal — itu cermin
 * pusat, sinkronisasi berikutnya akan menimpanya.
 *
 * Hapus anggota hanya bila belum punya riwayat sirkulasi
 * (pinjaman/reservasi); selain itu ditolak beralasan dan admin
 * diarahkan menonaktifkan. Hapus kelas hanya bila kosong.
 */

import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { Role } from '../auth/gezylogin.js'
import { hashPassword, MIN_PASSWORD_LENGTH } from '../auth/local.js'
import { jakartaDateKey } from '../circulation/circulation.js'
import type { DbPool } from '../db/pool.js'
import {
	ConflictError,
	NotFoundError,
	ValidationError,
} from '../http/errors.js'

export const ROLES: readonly Role[] = ['admin', 'petugas', 'guru', 'murid']

function cleanText(value: unknown, max: number): string | null {
	if (typeof value !== 'string') return null
	const trimmed = value.trim().replace(/\s+/g, ' ').slice(0, max)
	return trimmed === '' ? null : trimmed
}

function requireRoleValue(value: unknown): Role {
	if (
		typeof value === 'string' &&
		(ROLES as readonly string[]).includes(value)
	) {
		return value as Role
	}
	throw new ValidationError(
		`Peran tidak dikenal: ${String(value)} (pilih admin, petugas, guru, atau murid)`,
	)
}

export interface CalendarTerm {
	readonly yearName: string
	readonly semester: 'Ganjil' | 'Genap'
	readonly termName: string
	readonly yearStartsOn: string
	readonly yearEndsOn: string
	readonly startsOn: string
	readonly endsOn: string
}

/**
 * Term kalender untuk tanggal Jakarta 'YYYY-MM-DD': Ganjil
 * 1 Jul-31 Des, Genap 1 Jan-30 Jun (konvensi yang sama dengan
 * termDatesForPeriod sinkronisasi). Murni, untuk tes batas term.
 */
export function calendarTermForDate(dateKey: string): CalendarTerm {
	const year = Number(dateKey.slice(0, 4))
	const month = Number(dateKey.slice(5, 7))
	const startYear = month >= 7 ? year : year - 1
	const semester = month >= 7 ? 'Ganjil' : 'Genap'
	const yearName = `${startYear}/${startYear + 1}`
	return {
		yearName,
		semester,
		termName: `${semester}-${yearName}`,
		yearStartsOn: `${startYear}-07-01`,
		yearEndsOn: `${startYear + 1}-06-30`,
		startsOn:
			semester === 'Ganjil' ? `${startYear}-07-01` : `${startYear + 1}-01-01`,
		endsOn:
			semester === 'Ganjil' ? `${startYear}-12-31` : `${startYear + 1}-06-30`,
	}
}

function dateOnly(value: unknown): string {
	if (value instanceof Date) return value.toISOString().slice(0, 10)
	return String(value ?? '').slice(0, 10)
}

async function createCalendarTerm(
	pool: DbPool,
	cal: CalendarTerm,
): Promise<number> {
	await pool.query(
		`INSERT INTO academic_years (name, starts_on, ends_on)
		 VALUES (?, ?, ?)
		 ON DUPLICATE KEY UPDATE name = VALUES(name)`,
		[cal.yearName, cal.yearStartsOn, cal.yearEndsOn],
	)
	const [yearRows] = await pool.query<(RowDataPacket & { id: number })[]>(
		'SELECT id FROM academic_years WHERE name = ?',
		[cal.yearName],
	)
	const yearId = Number(yearRows[0]?.id)
	const [result] = await pool.query<ResultSetHeader>(
		`INSERT INTO terms (academic_year_id, central_id, name, starts_on, ends_on)
		 VALUES (?, NULL, ?, ?, ?)
		 ON DUPLICATE KEY UPDATE name = VALUES(name)`,
		[yearId, cal.termName, cal.startsOn, cal.endsOn],
	)
	if (result.insertId > 0) return result.insertId
	const [termRows] = await pool.query<(RowDataPacket & { id: number })[]>(
		'SELECT id FROM terms WHERE name = ?',
		[cal.termName],
	)
	return Number(termRows[0]?.id)
}

/**
 * Salin kelas + enrolmen aktif anggota aktif dari term lama ke
 * term baru (nama/tingkat/wali sama), lalu tutup enrolmen aktif
 * term lama jadi moved. Idempoten (INSERT IGNORE + kunci unik
 * kelas per term dan enrolmen per murid+term), aman balapan
 * dua pemicu bersamaan. Riwayat term lama tidak dihapus.
 */
async function copyClassesAndEnrollments(
	pool: DbPool,
	fromTermId: number,
	toTermId: number,
): Promise<void> {
	await pool.query(
		`INSERT IGNORE INTO classes
			(term_id, central_id, name, grade_level, homeroom_teacher_id)
		 SELECT ?, NULL, name, grade_level, homeroom_teacher_id
		 FROM classes WHERE term_id = ?`,
		[toTermId, fromTermId],
	)
	await pool.query(
		`INSERT IGNORE INTO enrollments
			(student_id, class_id, term_id, central_id, status)
		 SELECT e.student_id, nc.id, ?, NULL, 'active'
		 FROM enrollments e
		 JOIN classes oc ON oc.id = e.class_id
		 JOIN classes nc ON nc.term_id = ? AND nc.name = oc.name
		 JOIN users u ON u.id = e.student_id AND u.status = 'active'
		 WHERE e.term_id = ? AND e.status = 'active'`,
		[toTermId, toTermId, fromTermId],
	)
	await pool.query(
		"UPDATE enrollments SET status = 'moved' WHERE term_id = ? AND status = 'active'",
		[fromTermId],
	)
}

/**
 * Periode terbaru; buat tahun ajaran berjalan bila belum ada.
 *
 * Term lokal (central_id NULL, mode mandiri) yang sudah berakhir
 * digulirkan otomatis ke term kalender hari ini (0.9.0): term
 * baru dibuat, kelas + enrolmen aktif disalin apa adanya (naik
 * kelas tetap pekerjaan admin lewat ubah anggota/impor), dan
 * enrolmen term lama ditutup moved. Tanpa ini buku Paket mati
 * sesudah term pertama berakhir karena tidak ada term aktif.
 * Term pusat (central_id terisi) TIDAK pernah digulirkan lokal —
 * periode berikutnya milik GezyLogin dan datang lewat
 * sinkronisasi. `createIfMissing: false` untuk pemicu sirkulasi:
 * hanya menggulirkan term lokal yang sudah ada, tidak membuat
 * term pertama (itu tetap jalur kelas/impor seperti semula).
 */
export async function ensureCurrentTermId(
	pool: DbPool,
	now = new Date(),
	opts: { createIfMissing?: boolean } = {},
): Promise<number> {
	const today = jakartaDateKey(now)
	const [rows] = await pool.query<
		(RowDataPacket & {
			id: number
			central_id: number | null
			ends_on: Date | string
		})[]
	>('SELECT id, central_id, ends_on FROM terms ORDER BY id DESC LIMIT 1')
	const latest = rows[0]
	if (latest === undefined) {
		if (opts.createIfMissing === false) return 0
		return createCalendarTerm(pool, calendarTermForDate(today))
	}
	const latestId = Number(latest.id)
	// Masih berjalan / mulai di masa depan / milik pusat: apa adanya.
	if (dateOnly(latest.ends_on) >= today) return latestId
	if (latest.central_id !== null) return latestId
	const newTermId = await createCalendarTerm(pool, calendarTermForDate(today))
	if (newTermId === latestId || !(newTermId > 0)) return latestId
	await copyClassesAndEnrollments(pool, latestId, newTermId)
	return newTermId
}

// ---------------------------------------------------------------------------
// Kelas lokal
// ---------------------------------------------------------------------------

interface ClassRow extends RowDataPacket {
	id: number
	term_id: number
	central_id: number | null
	name: string
	grade_level: number
}

async function findClass(pool: DbPool, id: number): Promise<ClassRow> {
	const [rows] = await pool.query<ClassRow[]>(
		'SELECT id, term_id, central_id, name, grade_level FROM classes WHERE id = ?',
		[id],
	)
	const row = rows[0]
	if (row === undefined) throw new NotFoundError('Kelas tidak ditemukan')
	return row
}

function requireLocalClass(row: ClassRow): void {
	if (row.central_id !== null) {
		throw new ConflictError(
			`Kelas ${row.name} berasal dari GezyLogin pusat; ubah/hapus di Panel Admin GezyLogin lalu sinkronkan.`,
		)
	}
}

export async function createLocalClass(
	pool: DbPool,
	input: { name: unknown; gradeLevel: unknown },
): Promise<{ id: number; name: string; gradeLevel: number }> {
	const name = cleanText(input.name, 20)
	if (name === null) throw new ValidationError('Nama kelas wajib diisi')
	const gradeLevel = Number(input.gradeLevel)
	if (!Number.isInteger(gradeLevel) || gradeLevel < 1 || gradeLevel > 12) {
		throw new ValidationError('Tingkat kelas harus angka 1-12')
	}
	const termId = await ensureCurrentTermId(pool)
	const [dup] = await pool.query<ClassRow[]>(
		'SELECT id FROM classes WHERE term_id = ? AND name = ?',
		[termId, name],
	)
	if (dup[0] !== undefined) {
		throw new ConflictError(`Kelas ${name} sudah ada di periode ini`)
	}
	const [result] = await pool.query<ResultSetHeader>(
		'INSERT INTO classes (term_id, central_id, name, grade_level) VALUES (?, NULL, ?, ?)',
		[termId, name, gradeLevel],
	)
	return { id: result.insertId, name, gradeLevel }
}

export async function updateLocalClass(
	pool: DbPool,
	id: number,
	input: { name?: unknown; gradeLevel?: unknown },
): Promise<{ id: number; name: string; gradeLevel: number }> {
	const row = await findClass(pool, id)
	requireLocalClass(row)
	const name = input.name === undefined ? row.name : cleanText(input.name, 20)
	if (name === null) throw new ValidationError('Nama kelas wajib diisi')
	const gradeLevel =
		input.gradeLevel === undefined
			? Number(row.grade_level)
			: Number(input.gradeLevel)
	if (!Number.isInteger(gradeLevel) || gradeLevel < 1 || gradeLevel > 12) {
		throw new ValidationError('Tingkat kelas harus angka 1-12')
	}
	const [dup] = await pool.query<ClassRow[]>(
		'SELECT id FROM classes WHERE term_id = ? AND name = ? AND id <> ?',
		[row.term_id, name, id],
	)
	if (dup[0] !== undefined) {
		throw new ConflictError(`Kelas ${name} sudah ada di periode ini`)
	}
	await pool.query(
		'UPDATE classes SET name = ?, grade_level = ? WHERE id = ?',
		[name, gradeLevel, id],
	)
	return { id, name, gradeLevel }
}

export async function deleteLocalClass(
	pool: DbPool,
	id: number,
): Promise<void> {
	const row = await findClass(pool, id)
	requireLocalClass(row)
	const [rows] = await pool.query<(RowDataPacket & { total: number })[]>(
		'SELECT COUNT(*) AS total FROM enrollments WHERE class_id = ?',
		[id],
	)
	const total = Number(rows[0]?.total ?? 0)
	if (total > 0) {
		throw new ConflictError(
			`Kelas ${row.name} masih berisi ${total} anggota; pindahkan anggotanya dulu, baru kelas bisa dihapus.`,
		)
	}
	await pool.query('DELETE FROM classes WHERE id = ?', [id])
}

// ---------------------------------------------------------------------------
// Anggota lokal
// ---------------------------------------------------------------------------

interface MemberDbRow extends RowDataPacket {
	id: number
	full_name: string
	username: string | null
	role: Role
	status: string
	central_user_id: number | null
	central_role: string | null
}

async function findMember(pool: DbPool, id: number): Promise<MemberDbRow> {
	const [rows] = await pool.query<MemberDbRow[]>(
		'SELECT id, full_name, username, role, status, central_user_id, central_role FROM users WHERE id = ?',
		[id],
	)
	const row = rows[0]
	if (row === undefined) throw new NotFoundError('Anggota tidak ditemukan')
	return row
}

async function requireUsernameFree(
	pool: DbPool,
	username: string,
	exceptId: number | null,
): Promise<void> {
	const [rows] = await pool.query<(RowDataPacket & { id: number })[]>(
		'SELECT id FROM users WHERE username = ?',
		[username],
	)
	if (rows[0] !== undefined && Number(rows[0].id) !== exceptId) {
		throw new ConflictError(`Username ${username} sudah dipakai anggota lain`)
	}
}

/** Pasang/lepas enrolmen aktif anggota di kelas (null = lepas). */
async function setMemberClass(
	pool: DbPool,
	memberId: number,
	classId: number | null,
): Promise<void> {
	if (classId === null) {
		await pool.query(
			"UPDATE enrollments SET status = 'moved' WHERE student_id = ? AND status = 'active'",
			[memberId],
		)
		return
	}
	const cls = await findClass(pool, classId)
	await pool.query(
		`INSERT INTO enrollments (student_id, class_id, term_id, central_id, status)
		 VALUES (?, ?, ?, NULL, 'active')
		 ON DUPLICATE KEY UPDATE class_id = VALUES(class_id), status = 'active'`,
		[memberId, classId, cls.term_id],
	)
	await pool.query(
		"UPDATE enrollments SET status = 'moved' WHERE student_id = ? AND status = 'active' AND class_id <> ?",
		[memberId, classId],
	)
}

export interface MemberInput {
	readonly fullName: unknown
	readonly username: unknown
	readonly role?: unknown
	readonly classId?: unknown
	readonly phone?: unknown
	readonly email?: unknown
	readonly password?: unknown
}

export async function createLocalMember(
	pool: DbPool,
	input: MemberInput,
): Promise<{ id: number; username: string; role: Role }> {
	const fullName = cleanText(input.fullName, 191)
	if (fullName === null) throw new ValidationError('Nama anggota wajib diisi')
	const username = cleanText(input.username, 100)
	if (username === null) {
		throw new ValidationError('Username (NIS/NIP) wajib diisi')
	}
	const role = input.role === undefined ? 'murid' : requireRoleValue(input.role)
	await requireUsernameFree(pool, username, null)
	// Sandi awal: isian admin, atau username itu sendiri; selalu
	// wajib diganti saat login pertama.
	const password =
		typeof input.password === 'string' && input.password !== ''
			? input.password
			: username
	if (password.length < 4) {
		throw new ValidationError('Kata sandi awal minimal 4 karakter')
	}
	const [result] = await pool.query<ResultSetHeader>(
		`INSERT INTO users
			(idp_subject, central_user_id, full_name, username, email, phone,
			 password_hash, must_change_password, role, role_override,
		 role_override_role, status)
		 VALUES (NULL, NULL, ?, ?, ?, ?, ?, 1, ?, 1, ?, 'active')`,
		[
			fullName,
			username,
			cleanText(input.email, 191),
			cleanText(input.phone, 32),
			await hashPassword(password),
			role,
			role,
		],
	)
	const id = result.insertId
	const classId = Number(input.classId)
	if (Number.isInteger(classId) && classId > 0) {
		await setMemberClass(pool, id, classId)
	}
	return { id, username, role }
}

export async function updateLocalMember(
	pool: DbPool,
	id: number,
	input: Partial<MemberInput>,
): Promise<{ id: number }> {
	const row = await findMember(pool, id)
	const sets: string[] = []
	const params: unknown[] = []
	if (input.fullName !== undefined) {
		const fullName = cleanText(input.fullName, 191)
		if (fullName === null) throw new ValidationError('Nama anggota wajib diisi')
		sets.push('full_name = ?')
		params.push(fullName)
	}
	if (input.username !== undefined) {
		const username = cleanText(input.username, 100)
		if (username === null) {
			throw new ValidationError('Username (NIS/NIP) wajib diisi')
		}
		await requireUsernameFree(pool, username, id)
		sets.push('username = ?')
		params.push(username)
	}
	if (input.role !== undefined) {
		// Peran lokal dipin (role_override_role) supaya tidak hilang
		// ditimpa sinkronisasi/login SSO; admin efektif dari pusat
		// (app_admin berlingkup) tetap tampil admin selama lingkupnya
		// ada, pin berlaku lagi sesudah lingkup dicabut (0.8.0).
		const roleBaru = requireRoleValue(input.role)
		if (
			row.role === 'admin' &&
			roleBaru !== 'admin' &&
			row.status === 'active'
		) {
			const [others] = await pool.query<(RowDataPacket & { total: number })[]>(
				"SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND status = 'active' AND id <> ?",
				[id],
			)
			if (Number(others[0]?.total ?? 0) === 0) {
				throw new ConflictError(
					'Ini admin aktif terakhir; angkat admin lain dulu sebelum menurunkan perannya',
				)
			}
		}
		sets.push('role = ?', 'role_override = 1', 'role_override_role = ?')
		params.push(row.central_role === 'admin' ? 'admin' : roleBaru, roleBaru)
	}
	if (input.phone !== undefined) {
		sets.push('phone = ?')
		params.push(cleanText(input.phone, 32))
	}
	if (input.email !== undefined) {
		sets.push('email = ?')
		params.push(cleanText(input.email, 191))
	}
	if (sets.length > 0) {
		await pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, [
			...params,
			id,
		])
	}
	if (input.classId !== undefined) {
		const classId = Number(input.classId)
		await setMemberClass(
			pool,
			id,
			Number.isInteger(classId) && classId > 0 ? classId : null,
		)
	}
	void row
	return { id }
}

/** Aktif/nonaktif — tuas darurat, tidak dikunci saklar. */
export async function setMemberStatus(
	pool: DbPool,
	actorId: number,
	id: number,
	status: unknown,
): Promise<{ id: number; status: string }> {
	if (status !== 'active' && status !== 'deactivated') {
		throw new ValidationError('Status harus active atau deactivated')
	}
	const row = await findMember(pool, id)
	if (status === 'deactivated') {
		if (id === actorId) {
			throw new ConflictError('Tidak bisa menonaktifkan akun sendiri')
		}
		if (row.role === 'admin') {
			const [rows] = await pool.query<(RowDataPacket & { total: number })[]>(
				"SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND status = 'active' AND id <> ?",
				[id],
			)
			if (Number(rows[0]?.total ?? 0) === 0) {
				throw new ConflictError(
					'Ini admin aktif terakhir; angkat admin lain dulu sebelum menonaktifkannya',
				)
			}
		}
	}
	await pool.query('UPDATE users SET status = ? WHERE id = ?', [status, id])
	if (status === 'deactivated') {
		await pool.query('DELETE FROM sessions WHERE user_id = ?', [id])
	}
	return { id, status }
}

/** Reset sandi oleh admin — tuas darurat, tidak dikunci saklar. */
export async function resetMemberPassword(
	pool: DbPool,
	id: number,
	password: unknown,
): Promise<{ id: number }> {
	await findMember(pool, id)
	if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
		throw new ValidationError(
			`Kata sandi baru minimal ${MIN_PASSWORD_LENGTH} karakter`,
		)
	}
	await pool.query(
		'UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?',
		[await hashPassword(password), id],
	)
	await pool.query('DELETE FROM sessions WHERE user_id = ?', [id])
	return { id }
}

export async function deleteLocalMember(
	pool: DbPool,
	actorId: number,
	id: number,
): Promise<void> {
	const row = await findMember(pool, id)
	if (id === actorId) {
		throw new ConflictError('Tidak bisa menghapus akun sendiri')
	}
	const [rows] = await pool.query<
		(RowDataPacket & { loans: number; reservations: number })[]
	>(
		`SELECT
			(SELECT COUNT(*) FROM loans
			 WHERE member_id = ? OR created_by = ? OR returned_by = ?
			    OR fine_paid_by = ? OR fine_waived_by = ?) AS loans,
			(SELECT COUNT(*) FROM reservations WHERE member_id = ?) AS reservations`,
		[id, id, id, id, id, id],
	)
	const loans = Number(rows[0]?.loans ?? 0)
	const reservations = Number(rows[0]?.reservations ?? 0)
	if (loans > 0 || reservations > 0) {
		throw new ConflictError(
			`${row.full_name} sudah punya riwayat sirkulasi (${loans} pinjaman, ${reservations} reservasi) sehingga tidak bisa dihapus. Nonaktifkan saja akunnya — riwayat tetap utuh dan ia tidak bisa masuk lagi.`,
		)
	}
	await pool.query('DELETE FROM notifications WHERE user_id = ?', [id])
	await pool.query('DELETE FROM enrollments WHERE student_id = ?', [id])
	await pool.query('DELETE FROM sessions WHERE user_id = ?', [id])
	await pool.query(
		'UPDATE classes SET homeroom_teacher_id = NULL WHERE homeroom_teacher_id = ?',
		[id],
	)
	await pool.query(
		'UPDATE sync_runs SET started_by = NULL WHERE started_by = ?',
		[id],
	)
	await pool.query('DELETE FROM users WHERE id = ?', [id])
}

// ---------------------------------------------------------------------------
// Impor CSV anggota
// ---------------------------------------------------------------------------

export const MEMBER_CSV_HEADER =
	'username,nama,peran,kelas,phone,email,password'

export const MEMBER_CSV_TEMPLATE = `${MEMBER_CSV_HEADER}\n"0012345678","Contoh Murid","murid","7.1","","",""\n"198001012005011001","Contoh Guru","guru","","081234567890","",""\n`

/** Parser CSV koma + tanda kutip ganda + CRLF + BOM. Murni. */
export function parseCsv(text: string): string[][] {
	const rows: string[][] = []
	let row: string[] = []
	let field = ''
	let inQuotes = false
	const src = text.replace(/^\uFEFF/, '')
	for (let i = 0; i < src.length; i++) {
		const ch = src[i] as string
		if (inQuotes) {
			if (ch === '"') {
				if (src[i + 1] === '"') {
					field += '"'
					i++
				} else {
					inQuotes = false
				}
			} else {
				field += ch
			}
		} else if (ch === '"') {
			inQuotes = true
		} else if (ch === ',') {
			row.push(field)
			field = ''
		} else if (ch === '\n' || ch === '\r') {
			if (ch === '\r' && src[i + 1] === '\n') i++
			row.push(field)
			field = ''
			rows.push(row)
			row = []
		} else {
			field += ch
		}
	}
	if (field !== '' || row.length > 0) {
		row.push(field)
		rows.push(row)
	}
	return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

export interface MemberImportResult {
	readonly dibuat: number
	readonly diperbarui: number
	readonly gagal: number
	readonly kelasDibuat: string[]
	readonly barisGagal: { baris: number; username: string; alasan: string }[]
}

/**
 * Impor anggota dari CSV. Header wajib persis
 * `username,nama,peran,kelas,phone,email,password` (urutan kolom
 * boleh berbeda, huruf besar/kecil bebas; kolom selain username
 * dan nama boleh tidak ada). Upsert per username: kolom kosong
 * pada baris pembaruan mempertahankan nilai lama. Kelas yang
 * belum ada dibuatkan lokal dan dilaporkan di kelasDibuat.
 * Setiap baris gagal dilaporkan beralasan, tidak tertelan.
 */
export async function importMembersCsv(
	pool: DbPool,
	csvText: string,
): Promise<MemberImportResult> {
	const rows = parseCsv(csvText)
	if (rows.length === 0) {
		throw new ValidationError('CSV kosong')
	}
	const header = (rows[0] as string[]).map((h) => h.trim().toLowerCase())
	const col = (name: string) => header.indexOf(name)
	if (col('username') < 0 || col('nama') < 0) {
		throw new ValidationError(
			`Header CSV harus memuat kolom username dan nama. Templat: ${MEMBER_CSV_HEADER}`,
		)
	}
	const cell = (row: string[], name: string): string => {
		const idx = col(name)
		return idx >= 0 ? (row[idx] ?? '').trim() : ''
	}

	let dibuat = 0
	let diperbarui = 0
	const kelasDibuat: string[] = []
	const barisGagal: MemberImportResult['barisGagal'] = []
	const termId = await ensureCurrentTermId(pool)

	const classIdByName = async (name: string): Promise<number> => {
		const [found] = await pool.query<ClassRow[]>(
			'SELECT id FROM classes WHERE term_id = ? AND name = ?',
			[termId, name],
		)
		if (found[0] !== undefined) return Number(found[0].id)
		const gradeMatch = /^(\d{1,2})/.exec(name)
		const grade = gradeMatch
			? Math.min(12, Math.max(1, Number(gradeMatch[1])))
			: 7
		const created = await createLocalClass(pool, {
			name,
			gradeLevel: grade,
		})
		kelasDibuat.push(name)
		return created.id
	}

	for (let i = 1; i < rows.length; i++) {
		const row = rows[i] as string[]
		const baris = i + 1
		const username = cell(row, 'username')
		try {
			const nama = cell(row, 'nama')
			if (username === '') throw new Error('username kosong')
			if (nama === '') throw new Error('nama kosong')
			const peranRaw = cell(row, 'peran')
			const role =
				peranRaw === '' ? null : requireRoleValue(peranRaw.toLowerCase())
			const kelas = cell(row, 'kelas')
			const phone = cell(row, 'phone')
			const email = cell(row, 'email')
			const password = cell(row, 'password')

			const [existingRows] = await pool.query<MemberDbRow[]>(
				'SELECT id, full_name, username, role, status, central_user_id FROM users WHERE username = ?',
				[username],
			)
			const existing = existingRows[0]
			let memberId: number
			if (existing === undefined) {
				const created = await createLocalMember(pool, {
					fullName: nama,
					username,
					role: role ?? 'murid',
					phone: phone || undefined,
					email: email || undefined,
					password: password || undefined,
				})
				memberId = created.id
				dibuat++
			} else {
				memberId = Number(existing.id)
				const patch: { -readonly [K in keyof MemberInput]?: MemberInput[K] } = {
					fullName: nama,
				}
				if (role !== null) patch.role = role
				if (phone !== '') patch.phone = phone
				if (email !== '') patch.email = email
				await updateLocalMember(pool, memberId, patch)
				if (password !== '') {
					await pool.query(
						'UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?',
						[await hashPassword(password), memberId],
					)
				}
				diperbarui++
			}
			if (kelas !== '') {
				await setMemberClass(pool, memberId, await classIdByName(kelas))
			}
		} catch (error) {
			barisGagal.push({
				baris,
				username,
				alasan: error instanceof Error ? error.message : String(error),
			})
		}
	}
	return {
		dibuat,
		diperbarui,
		gagal: barisGagal.length,
		kelasDibuat,
		barisGagal,
	}
}
