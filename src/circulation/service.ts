/**
 * Transaksi sirkulasi (0.4.0) — pinjam/kembali/perpanjang/
 * reservasi dengan transaksi MariaDB sungguhan.
 *
 * Satu eksemplar tidak bisa dipinjam dua orang: baris eksemplar
 * dikunci SELECT ... FOR UPDATE di dalam transaksi, status
 * eksemplar berubah atomik dengan baris pinjaman. Anggota
 * dikunci juga supaya cek kuota per jenis tidak balapan dengan
 * pinjaman lain anggota yang sama.
 *
 * Anggota nonaktif tidak bisa pinjam baru; pinjaman aktifnya
 * tetap tercatat sampai kembali (pengembalian tidak diblokir).
 * Denda belum lunas TIDAK mengunci pinjaman baru (belum ada
 * keputusan owner untuk mengunci) — hanya peringatan petugas.
 */

import type {
	PoolConnection,
	ResultSetHeader,
	RowDataPacket,
} from 'mysql2/promise'
import type { Role } from '../auth/gezylogin.js'
import type { DbPool } from '../db/pool.js'
import { ConflictError, NotFoundError } from '../http/errors.js'
import { ensureCurrentTermId } from '../local/members.js'
import {
	assertQuota,
	type CollectionRule,
	checkRenewal,
	computeDueAt,
	computeFine,
	computeRenewedDueAt,
	jakartaDateKey,
	overdueDays,
	quotaFor,
	reservationReadyUntil,
} from './circulation.js'

export interface LoanView {
	id: number
	copyId: number
	barcode: string
	bookId: number
	title: string
	collectionTypeId: number
	collectionTypeName: string
	memberId: number
	memberName: string
	memberUsername: string | null
	className: string | null
	borrowedAt: string
	dueAt: string
	returnedAt: string | null
	renewalsUsed: number
	finePerDaySnapshot: number
	fineAmount: number | null
	finePaidAt: string | null
	fineWaivedAt: string | null
	fineWaiveNote: string | null
	status: string
	overdueDays: number
}

export interface ReservationView {
	id: number
	bookId: number
	title: string
	memberId: number
	memberName: string
	memberUsername: string | null
	reservedAt: string
	status: string
	readyCopyId: number | null
	readyBarcode: string | null
	readyUntil: string | null
	queuePosition: number | null
}

interface LoanRow extends RowDataPacket {
	id: number
	copy_id: number
	barcode: string
	book_id: number
	title: string
	collection_type_id: number
	collection_type_name: string
	member_id: number
	member_name: string
	member_username: string | null
	class_name: string | null
	borrowed_at: Date | string
	due_at: Date | string
	returned_at: Date | string | null
	renewals_used: number
	fine_per_day_snapshot: number
	fine_amount: number | null
	fine_paid_at: Date | string | null
	fine_waived_at: Date | string | null
	fine_waive_note: string | null
	status: string
}

// Join kelas selalu ke enrolmen aktif term TERBARU (0.9.0):
// enrolmen term lama yang belum tertutup tidak menggandakan
// baris pinjaman/anggota/laporan sesudah ganti semester.
const LOAN_SELECT = `SELECT l.id, l.copy_id, cp.barcode, cp.book_id,
		b.title, b.collection_type_id, t.name AS collection_type_name,
		l.member_id, u.full_name AS member_name,
		u.username AS member_username, c.name AS class_name,
		l.borrowed_at, l.due_at, l.returned_at, l.renewals_used,
		l.fine_per_day_snapshot, l.fine_amount, l.fine_paid_at,
		l.fine_waived_at, l.fine_waive_note, l.status
	FROM loans l
	JOIN copies cp ON cp.id = l.copy_id
	JOIN books b ON b.id = cp.book_id
	JOIN collection_types t ON t.id = b.collection_type_id
	JOIN users u ON u.id = l.member_id
	LEFT JOIN enrollments e
	  ON e.student_id = u.id AND e.status = 'active' AND e.term_id = (SELECT MAX(id) FROM terms)
	LEFT JOIN classes c ON c.id = e.class_id`

function iso(value: Date | string | null): string | null {
	if (value === null) return null
	return value instanceof Date
		? value.toISOString()
		: new Date(value).toISOString()
}

export function mapLoan(r: LoanRow, now = new Date()): LoanView {
	const dueAt = new Date(r.due_at)
	return {
		id: r.id,
		copyId: r.copy_id,
		barcode: r.barcode,
		bookId: r.book_id,
		title: r.title,
		collectionTypeId: r.collection_type_id,
		collectionTypeName: r.collection_type_name,
		memberId: r.member_id,
		memberName: r.member_name,
		memberUsername: r.member_username,
		className: r.class_name,
		borrowedAt: iso(r.borrowed_at) as string,
		dueAt: dueAt.toISOString(),
		returnedAt: iso(r.returned_at),
		renewalsUsed: Number(r.renewals_used),
		finePerDaySnapshot: Number(r.fine_per_day_snapshot),
		fineAmount: r.fine_amount === null ? null : Number(r.fine_amount),
		finePaidAt: iso(r.fine_paid_at),
		fineWaivedAt: iso(r.fine_waived_at),
		fineWaiveNote: r.fine_waive_note,
		status: r.status,
		overdueDays: r.status === 'aktif' ? overdueDays(dueAt, now) : 0,
	}
}

export async function getLoan(
	db: DbPool | PoolConnection,
	id: number,
): Promise<LoanView | null> {
	const [rows] = await db.query<LoanRow[]>(`${LOAN_SELECT} WHERE l.id = ?`, [
		id,
	])
	return rows[0] ? mapLoan(rows[0]) : null
}

interface RuleRow extends RowDataPacket {
	id: number
	code: string
	name: string
	loan_days_student: number | null
	loan_days_staff: number | null
	loan_until_term_end: number
	quota_student: number
	quota_staff: number
	fine_per_day: number
	max_renewals: number
	is_active: number
}

function mapRule(r: RuleRow): CollectionRule {
	return {
		id: r.id,
		code: r.code,
		name: r.name,
		loanDaysStudent:
			r.loan_days_student === null ? null : Number(r.loan_days_student),
		loanDaysStaff:
			r.loan_days_staff === null ? null : Number(r.loan_days_staff),
		loanUntilTermEnd: Number(r.loan_until_term_end) === 1,
		quotaStudent: Number(r.quota_student),
		quotaStaff: Number(r.quota_staff),
		finePerDay: Number(r.fine_per_day),
		maxRenewals: Number(r.max_renewals),
		isActive: Number(r.is_active) === 1,
	}
}

/** Tanggal akhir term aktif hari ini (Jakarta); null bila tidak ada. */
export async function activeTermEndsOn(
	db: DbPool | PoolConnection,
	now = new Date(),
): Promise<string | null> {
	const today = jakartaDateKey(now)
	const [rows] = await db.query<(RowDataPacket & { ends_on: Date | string })[]>(
		`SELECT ends_on FROM terms
		 WHERE starts_on <= ? AND ends_on >= ?
		 ORDER BY starts_on DESC LIMIT 1`,
		[today, today],
	)
	const endsOn = rows[0]?.ends_on
	if (endsOn === undefined) return null
	return endsOn instanceof Date
		? endsOn.toISOString().slice(0, 10)
		: String(endsOn).slice(0, 10)
}

async function withTransaction<T>(
	pool: DbPool,
	work: (conn: PoolConnection) => Promise<T>,
): Promise<T> {
	const conn = await pool.getConnection()
	try {
		await conn.beginTransaction()
		const result = await work(conn)
		await conn.commit()
		return result
	} catch (error) {
		await conn.rollback()
		throw error
	} finally {
		conn.release()
	}
}

export interface MemberSummary {
	id: number
	fullName: string
	username: string | null
	role: Role
	status: string
	className: string | null
	quotas: {
		collectionTypeId: number
		collectionTypeName: string
		active: number
		quota: number
	}[]
	unpaidFineTotal: number
	unpaidFineCount: number
}

/** Ringkasan anggota untuk layar petugas: kuota per jenis + denda. */
export async function memberSummary(
	pool: DbPool,
	memberId: number,
): Promise<MemberSummary | null> {
	const [users] = await pool.query<
		(RowDataPacket & {
			id: number
			full_name: string
			username: string | null
			role: Role
			status: string
			class_name: string | null
		})[]
	>(
		`SELECT u.id, u.full_name, u.username, u.role, u.status,
		        c.name AS class_name
		 FROM users u
		 LEFT JOIN enrollments e
		   ON e.student_id = u.id AND e.status = 'active' AND e.term_id = (SELECT MAX(id) FROM terms)
		 LEFT JOIN classes c ON c.id = e.class_id
		 WHERE u.id = ?`,
		[memberId],
	)
	const user = users[0]
	if (user === undefined) return null
	const [types] = await pool.query<RuleRow[]>(
		'SELECT * FROM collection_types WHERE is_active = 1 ORDER BY name',
	)
	const [activeRows] = await pool.query<
		(RowDataPacket & { collection_type_id: number; total: number })[]
	>(
		`SELECT b.collection_type_id, COUNT(*) AS total
		 FROM loans l
		 JOIN copies cp ON cp.id = l.copy_id
		 JOIN books b ON b.id = cp.book_id
		 WHERE l.member_id = ? AND l.status = 'aktif'
		 GROUP BY b.collection_type_id`,
		[memberId],
	)
	const activeByType = new Map(
		activeRows.map((r) => [r.collection_type_id, Number(r.total)]),
	)
	const [fineRows] = await pool.query<
		(RowDataPacket & { total: number | null; count: number })[]
	>(
		`SELECT SUM(fine_amount) AS total, COUNT(*) AS count FROM loans
		 WHERE member_id = ? AND status = 'kembali'
		   AND fine_amount > 0 AND fine_paid_at IS NULL
		   AND fine_waived_at IS NULL`,
		[memberId],
	)
	return {
		id: user.id,
		fullName: user.full_name,
		username: user.username,
		role: user.role,
		status: user.status,
		className: user.class_name,
		quotas: types.map((t) => {
			const rule = mapRule(t)
			return {
				collectionTypeId: rule.id,
				collectionTypeName: rule.name,
				active: activeByType.get(rule.id) ?? 0,
				quota: quotaFor(rule, user.role),
			}
		}),
		unpaidFineTotal: Number(fineRows[0]?.total ?? 0),
		unpaidFineCount: Number(fineRows[0]?.count ?? 0),
	}
}

interface CopyLockRow extends RowDataPacket {
	id: number
	book_id: number
	barcode: string
	condition: string
	status: string
	title: string
	collection_type_id: number
}

export async function borrowCopy(
	pool: DbPool,
	input: {
		barcode: string
		memberId: number | null
		username: string | null
		actorId: number
		now?: Date
	},
): Promise<{ loan: LoanView; warnings: string[] }> {
	const now = input.now ?? new Date()
	// Mode mandiri melewati batas term: term kalender berikutnya
	// dibuat + kelas/enrolmen disalin dulu (0.9.0) supaya buku
	// Paket tidak mati. Term pusat (central_id terisi) tidak
	// pernah digulirkan lokal; kegagalan di sini tidak memblokir
	// pinjaman umum — Paket akan galat jelas seperti semula.
	await ensureCurrentTermId(pool, now, { createIfMissing: false }).catch(
		() => undefined,
	)
	return withTransaction(pool, async (conn) => {
		// Anggota dikunci dulu (kuota), lalu eksemplar.
		const memberWhere = input.memberId !== null ? 'u.id = ?' : 'u.username = ?'
		const memberParam = input.memberId ?? input.username
		const [members] = await conn.query<
			(RowDataPacket & {
				id: number
				full_name: string
				role: Role
				status: string
			})[]
		>(
			`SELECT u.id, u.full_name, u.role, u.status FROM users u
			 WHERE ${memberWhere} FOR UPDATE`,
			[memberParam],
		)
		const member = members[0]
		if (member === undefined) {
			throw new NotFoundError(
				'Anggota tidak ditemukan; cari nama atau username NIS/NIP dulu',
			)
		}
		if (member.status !== 'active') {
			throw new ConflictError(
				`${member.full_name} berstatus nonaktif dan tidak bisa pinjam baru. Pinjaman aktifnya tetap tercatat sampai kembali.`,
			)
		}

		const [copies] = await conn.query<CopyLockRow[]>(
			`SELECT cp.id, cp.book_id, cp.barcode, cp.\`condition\`,
			        cp.status, b.title, b.collection_type_id
			 FROM copies cp JOIN books b ON b.id = cp.book_id
			 WHERE cp.barcode = ? FOR UPDATE`,
			[input.barcode],
		)
		const copy = copies[0]
		if (copy === undefined) {
			throw new NotFoundError(`Barcode tidak dikenal: ${input.barcode}`)
		}
		if (copy.condition !== 'baik') {
			throw new ConflictError(
				`Eksemplar ${copy.barcode} berstatus kondisi ${copy.condition}, tidak bisa dipinjam.`,
			)
		}
		if (copy.status === 'dipinjam') {
			throw new ConflictError(
				`Eksemplar ${copy.barcode} sedang dipinjam anggota lain.`,
			)
		}

		// Antrean reservasi buku ini: yang siap ditahan untuk
		// anggota tertentu; yang menunggu berhak duluan.
		const [reservations] = await conn.query<
			(RowDataPacket & {
				id: number
				member_id: number
				status: string
				ready_copy_id: number | null
			})[]
		>(
			`SELECT r.id, r.member_id, r.status, r.ready_copy_id
			 FROM reservations r JOIN users mu ON mu.id = r.member_id
			 WHERE r.book_id = ? AND r.status IN ('menunggu', 'siap')
			   AND mu.status = 'active'
			 ORDER BY r.reserved_at, r.id FOR UPDATE`,
			[copy.book_id],
		)
		const readyForCopy = reservations.find(
			(r) => r.status === 'siap' && r.ready_copy_id === copy.id,
		)
		if (copy.status === 'direservasi') {
			if (readyForCopy === undefined || readyForCopy.member_id !== member.id) {
				throw new ConflictError(
					`Eksemplar ${copy.barcode} sedang ditahan untuk reservasi anggota lain.`,
				)
			}
		}
		const firstWaiting = reservations.find((r) => r.status === 'menunggu')
		if (
			copy.status === 'tersedia' &&
			firstWaiting !== undefined &&
			firstWaiting.member_id !== member.id
		) {
			throw new ConflictError(
				'Buku ini ada antrean reservasi; anggota yang mengantre berhak duluan.',
			)
		}

		const [types] = await conn.query<RuleRow[]>(
			'SELECT * FROM collection_types WHERE id = ?',
			[copy.collection_type_id],
		)
		const ruleRow = types[0]
		if (ruleRow === undefined) {
			throw new NotFoundError('Jenis koleksi buku tidak ditemukan')
		}
		const rule = mapRule(ruleRow)
		if (!rule.isActive) {
			throw new ConflictError(
				`Jenis koleksi ${rule.name} nonaktif; buku ini tidak bisa dipinjam.`,
			)
		}
		const [activeRows] = await conn.query<
			(RowDataPacket & { total: number })[]
		>(
			`SELECT COUNT(*) AS total FROM loans l
			 JOIN copies cp ON cp.id = l.copy_id
			 JOIN books b ON b.id = cp.book_id
			 WHERE l.member_id = ? AND l.status = 'aktif'
			   AND b.collection_type_id = ?`,
			[member.id, rule.id],
		)
		assertQuota({
			rule,
			role: member.role,
			activeLoansOfType: Number(activeRows[0]?.total ?? 0),
		})

		const dueAt = computeDueAt({
			now,
			role: member.role,
			rule,
			termEndsOn: rule.loanUntilTermEnd
				? await activeTermEndsOn(conn, now)
				: null,
		})
		const [inserted] = await conn.query<ResultSetHeader>(
			`INSERT INTO loans
				(copy_id, member_id, borrowed_at, due_at, renewals_used,
				 fine_per_day_snapshot, status, created_by)
			 VALUES (?, ?, ?, ?, 0, ?, 'aktif', ?)`,
			[copy.id, member.id, now, dueAt, rule.finePerDay, input.actorId],
		)
		await conn.query<ResultSetHeader>(
			"UPDATE copies SET status = 'dipinjam' WHERE id = ?",
			[copy.id],
		)
		// Reservasi anggota ini untuk buku yang sama terpenuhi.
		await conn.query<ResultSetHeader>(
			`UPDATE reservations SET status = 'selesai'
			 WHERE book_id = ? AND member_id = ?
			   AND status IN ('menunggu', 'siap')`,
			[copy.book_id, member.id],
		)

		const [fineRows] = await conn.query<
			(RowDataPacket & { total: number | null; count: number })[]
		>(
			`SELECT SUM(fine_amount) AS total, COUNT(*) AS count FROM loans
			 WHERE member_id = ? AND status = 'kembali'
			   AND fine_amount > 0 AND fine_paid_at IS NULL
			   AND fine_waived_at IS NULL`,
			[member.id],
		)
		const warnings: string[] = []
		const unpaid = Number(fineRows[0]?.total ?? 0)
		if (unpaid > 0) {
			warnings.push(
				`Peringatan: ${member.full_name} punya ${Number(fineRows[0]?.count ?? 0)} denda belum lunas senilai Rp${unpaid.toLocaleString('id-ID')}. Pinjaman tetap dilayani.`,
			)
		}
		const loan = await getLoan(conn, inserted.insertId)
		if (loan === null) throw new Error('Pinjaman baru tidak terbaca')
		return { loan, warnings }
	})
}

export async function returnLoan(
	pool: DbPool,
	input: {
		loanId?: number
		barcode?: string
		actorId: number
		now?: Date
	},
): Promise<{
	loan: LoanView
	overdueDays: number
	reservationReadyFor: {
		memberId: number
		memberName: string
		readyUntil: string
	} | null
}> {
	const now = input.now ?? new Date()
	await ensureCurrentTermId(pool, now, { createIfMissing: false }).catch(
		() => undefined,
	)
	return withTransaction(pool, async (conn) => {
		const where = input.loanId !== undefined ? 'l.id = ?' : 'cp.barcode = ?'
		const param = input.loanId ?? input.barcode
		const [loans] = await conn.query<
			(RowDataPacket & {
				id: number
				copy_id: number
				book_id: number
				due_at: Date | string
				fine_per_day_snapshot: number
				status: string
				barcode: string
			})[]
		>(
			`SELECT l.id, l.copy_id, cp.book_id, l.due_at,
			        l.fine_per_day_snapshot, l.status, cp.barcode
			 FROM loans l JOIN copies cp ON cp.id = l.copy_id
			 WHERE ${where} AND l.status = 'aktif'
			 ORDER BY l.id DESC LIMIT 1 FOR UPDATE`,
			[param],
		)
		const loan = loans[0]
		if (loan === undefined) {
			throw new NotFoundError(
				input.barcode !== undefined
					? `Tidak ada pinjaman aktif untuk barcode ${input.barcode}`
					: 'Pinjaman aktif tidak ditemukan',
			)
		}
		// Kunci eksemplar supaya statusnya berubah atomik.
		await conn.query('SELECT id FROM copies WHERE id = ? FOR UPDATE', [
			loan.copy_id,
		])
		const fine = computeFine({
			dueAt: new Date(loan.due_at),
			returnedAt: now,
			finePerDaySnapshot: Number(loan.fine_per_day_snapshot),
		})
		await conn.query<ResultSetHeader>(
			`UPDATE loans SET status = 'kembali', returned_at = ?,
			        fine_amount = ?, returned_by = ?
			 WHERE id = ?`,
			[now, fine.fineAmount, input.actorId, loan.id],
		)

		// Antrean pertama mendapat eksemplar ini, ditahan 2 hari.
		const [queue] = await conn.query<
			(RowDataPacket & { id: number; member_id: number; member_name: string })[]
		>(
			`SELECT r.id, r.member_id, u.full_name AS member_name
			 FROM reservations r JOIN users u ON u.id = r.member_id
			 WHERE r.book_id = ? AND r.status = 'menunggu' AND u.status = 'active'
			 ORDER BY r.reserved_at, r.id LIMIT 1 FOR UPDATE`,
			[loan.book_id],
		)
		let reservationReadyFor: {
			memberId: number
			memberName: string
			readyUntil: string
		} | null = null
		const next = queue[0]
		if (next !== undefined) {
			const readyUntil = reservationReadyUntil(now)
			await conn.query<ResultSetHeader>(
				`UPDATE reservations SET status = 'siap',
				        ready_copy_id = ?, ready_until = ?
				 WHERE id = ?`,
				[loan.copy_id, readyUntil, next.id],
			)
			await conn.query<ResultSetHeader>(
				"UPDATE copies SET status = 'direservasi' WHERE id = ?",
				[loan.copy_id],
			)
			reservationReadyFor = {
				memberId: next.member_id,
				memberName: next.member_name,
				readyUntil: readyUntil.toISOString(),
			}
		} else {
			await conn.query<ResultSetHeader>(
				"UPDATE copies SET status = 'tersedia' WHERE id = ?",
				[loan.copy_id],
			)
		}
		const view = await getLoan(conn, loan.id)
		if (view === null) throw new Error('Pinjaman tidak terbaca')
		return { loan: view, overdueDays: fine.overdueDays, reservationReadyFor }
	})
}

export async function renewLoan(
	pool: DbPool,
	input: {
		loanId?: number
		barcode?: string
		now?: Date
	},
): Promise<{ loan: LoanView }> {
	const now = input.now ?? new Date()
	await ensureCurrentTermId(pool, now, { createIfMissing: false }).catch(
		() => undefined,
	)
	return withTransaction(pool, async (conn) => {
		const where = input.loanId !== undefined ? 'l.id = ?' : 'cp.barcode = ?'
		const param = input.loanId ?? input.barcode
		const [loans] = await conn.query<
			(RowDataPacket & {
				id: number
				book_id: number
				collection_type_id: number
				member_role: Role
				due_at: Date | string
				renewals_used: number
			})[]
		>(
			`SELECT l.id, cp.book_id, b.collection_type_id,
			        u.role AS member_role, l.due_at, l.renewals_used
			 FROM loans l
			 JOIN copies cp ON cp.id = l.copy_id
			 JOIN books b ON b.id = cp.book_id
			 JOIN users u ON u.id = l.member_id
			 WHERE ${where} AND l.status = 'aktif'
			 ORDER BY l.id DESC LIMIT 1 FOR UPDATE`,
			[param],
		)
		const loan = loans[0]
		if (loan === undefined) {
			throw new NotFoundError(
				input.barcode !== undefined
					? `Tidak ada pinjaman aktif untuk barcode ${input.barcode}`
					: 'Pinjaman aktif tidak ditemukan',
			)
		}
		const [types] = await conn.query<RuleRow[]>(
			'SELECT * FROM collection_types WHERE id = ?',
			[loan.collection_type_id],
		)
		const ruleRow = types[0]
		if (ruleRow === undefined) {
			throw new NotFoundError('Jenis koleksi buku tidak ditemukan')
		}
		const rule = mapRule(ruleRow)
		const [queue] = await conn.query<(RowDataPacket & { total: number })[]>(
			`SELECT COUNT(*) AS total FROM reservations r
			 JOIN users u ON u.id = r.member_id
			 WHERE r.book_id = ? AND r.status = 'menunggu'
			   AND u.status = 'active'`,
			[loan.book_id],
		)
		const check = checkRenewal({
			rule,
			renewalsUsed: Number(loan.renewals_used),
			dueAt: new Date(loan.due_at),
			now,
			hasWaitingReservation: Number(queue[0]?.total ?? 0) > 0,
		})
		if (!check.ok) throw new ConflictError(check.reason as string)
		const dueAt = computeRenewedDueAt({
			dueAt: new Date(loan.due_at),
			role: loan.member_role,
			rule,
			termEndsOn: rule.loanUntilTermEnd
				? await activeTermEndsOn(conn, now)
				: null,
		})
		await conn.query<ResultSetHeader>(
			`UPDATE loans SET due_at = ?, renewals_used = renewals_used + 1
			 WHERE id = ?`,
			[dueAt, loan.id],
		)
		const view = await getLoan(conn, loan.id)
		if (view === null) throw new Error('Pinjaman tidak terbaca')
		return { loan: view }
	})
}

export async function settleFine(
	pool: DbPool,
	input: {
		loanId: number
		actorId: number
		action: 'pay' | 'waive'
		note?: string
		now?: Date
	},
): Promise<{ loan: LoanView }> {
	const now = input.now ?? new Date()
	return withTransaction(pool, async (conn) => {
		const [loans] = await conn.query<
			(RowDataPacket & {
				id: number
				status: string
				fine_amount: number | null
				fine_paid_at: Date | string | null
				fine_waived_at: Date | string | null
			})[]
		>(
			`SELECT id, status, fine_amount, fine_paid_at, fine_waived_at
			 FROM loans WHERE id = ? FOR UPDATE`,
			[input.loanId],
		)
		const loan = loans[0]
		if (loan === undefined) throw new NotFoundError('Pinjaman tidak ditemukan')
		if (loan.status !== 'kembali') {
			throw new ConflictError(
				'Denda baru dihitung saat buku kembali; pinjaman ini masih aktif.',
			)
		}
		if (loan.fine_amount === null || Number(loan.fine_amount) < 1) {
			throw new ConflictError('Pinjaman ini tidak punya denda.')
		}
		if (loan.fine_paid_at !== null) {
			throw new ConflictError('Denda pinjaman ini sudah lunas.')
		}
		if (loan.fine_waived_at !== null) {
			throw new ConflictError('Denda pinjaman ini sudah dibebaskan.')
		}
		if (input.action === 'pay') {
			await conn.query<ResultSetHeader>(
				'UPDATE loans SET fine_paid_at = ?, fine_paid_by = ? WHERE id = ?',
				[now, input.actorId, loan.id],
			)
		} else {
			await conn.query<ResultSetHeader>(
				`UPDATE loans SET fine_waived_at = ?, fine_waived_by = ?,
				        fine_waive_note = ?
				 WHERE id = ?`,
				[now, input.actorId, input.note ?? null, loan.id],
			)
		}
		const view = await getLoan(conn, loan.id)
		if (view === null) throw new Error('Pinjaman tidak terbaca')
		return { loan: view }
	})
}

interface ReservationRow extends RowDataPacket {
	id: number
	book_id: number
	title: string
	member_id: number
	member_name: string
	member_username: string | null
	reserved_at: Date | string
	status: string
	ready_copy_id: number | null
	ready_barcode: string | null
	ready_until: Date | string | null
	queue_position: number | null
}

const RESERVATION_SELECT = `SELECT r.id, r.book_id, b.title,
		r.member_id, u.full_name AS member_name,
		u.username AS member_username, r.reserved_at, r.status,
		r.ready_copy_id, cp.barcode AS ready_barcode, r.ready_until,
		CASE WHEN r.status = 'menunggu' THEN (
			SELECT COUNT(*) FROM reservations q
			WHERE q.book_id = r.book_id AND q.status = 'menunggu'
			  AND (q.reserved_at < r.reserved_at
			    OR (q.reserved_at = r.reserved_at AND q.id <= r.id))
		) ELSE NULL END AS queue_position
	FROM reservations r
	JOIN books b ON b.id = r.book_id
	JOIN users u ON u.id = r.member_id
	LEFT JOIN copies cp ON cp.id = r.ready_copy_id`

export function mapReservation(r: ReservationRow): ReservationView {
	return {
		id: r.id,
		bookId: r.book_id,
		title: r.title,
		memberId: r.member_id,
		memberName: r.member_name,
		memberUsername: r.member_username,
		reservedAt: iso(r.reserved_at) as string,
		status: r.status,
		readyCopyId: r.ready_copy_id,
		readyBarcode: r.ready_barcode,
		readyUntil: iso(r.ready_until),
		queuePosition: r.queue_position === null ? null : Number(r.queue_position),
	}
}

export async function listReservations(
	pool: DbPool,
	whereSql: string,
	params: unknown[],
	limit: number,
	offset: number,
): Promise<{ reservations: ReservationView[]; total: number }> {
	const [countRows] = await pool.query<(RowDataPacket & { total: number })[]>(
		`SELECT COUNT(*) AS total FROM reservations r ${whereSql}`,
		params,
	)
	const [rows] = await pool.query<ReservationRow[]>(
		`${RESERVATION_SELECT} ${whereSql}
		 ORDER BY r.reserved_at, r.id LIMIT ? OFFSET ?`,
		[...params, limit, offset],
	)
	return {
		reservations: rows.map(mapReservation),
		total: Number(countRows[0]?.total ?? 0),
	}
}

export async function createReservation(
	pool: DbPool,
	input: { bookId: number; memberId: number; now?: Date },
): Promise<{ reservation: ReservationView }> {
	const now = input.now ?? new Date()
	return withTransaction(pool, async (conn) => {
		const [books] = await conn.query<
			(RowDataPacket & { id: number; title: string })[]
		>('SELECT id, title FROM books WHERE id = ? FOR UPDATE', [input.bookId])
		const book = books[0]
		if (book === undefined) throw new NotFoundError('Buku tidak ditemukan')
		const [available] = await conn.query<(RowDataPacket & { total: number })[]>(
			`SELECT COUNT(*) AS total FROM copies
			 WHERE book_id = ? AND status = 'tersedia' AND \`condition\` = 'baik'`,
			[input.bookId],
		)
		if (Number(available[0]?.total ?? 0) > 0) {
			throw new ConflictError(
				'Buku ini masih ada eksemplar tersedia; pinjam langsung di meja petugas, tidak perlu reservasi.',
			)
		}
		const [borrowing] = await conn.query<(RowDataPacket & { total: number })[]>(
			`SELECT COUNT(*) AS total FROM loans l
			 JOIN copies cp ON cp.id = l.copy_id
			 WHERE cp.book_id = ? AND l.member_id = ? AND l.status = 'aktif'`,
			[input.bookId, input.memberId],
		)
		if (Number(borrowing[0]?.total ?? 0) > 0) {
			throw new ConflictError('Anda sedang meminjam buku ini.')
		}
		const [existing] = await conn.query<(RowDataPacket & { id: number })[]>(
			`SELECT id FROM reservations
			 WHERE book_id = ? AND member_id = ?
			   AND status IN ('menunggu', 'siap') FOR UPDATE`,
			[input.bookId, input.memberId],
		)
		if (existing[0] !== undefined) {
			throw new ConflictError('Anda sudah mengantre reservasi buku ini.')
		}
		const [inserted] = await conn.query<ResultSetHeader>(
			`INSERT INTO reservations (book_id, member_id, reserved_at, status)
			 VALUES (?, ?, ?, 'menunggu')`,
			[input.bookId, input.memberId, now],
		)
		const [rows] = await conn.query<ReservationRow[]>(
			`${RESERVATION_SELECT} WHERE r.id = ?`,
			[inserted.insertId],
		)
		const row = rows[0]
		if (row === undefined) throw new Error('Reservasi baru tidak terbaca')
		return { reservation: mapReservation(row) }
	})
}

export async function cancelReservation(
	pool: DbPool,
	input: {
		reservationId: number
		actorId: number
		actorRole: Role
		now?: Date
	},
): Promise<{ cancelled: number; reservationReadyFor: string | null }> {
	const now = input.now ?? new Date()
	return withTransaction(pool, async (conn) => {
		const [rows] = await conn.query<
			(RowDataPacket & {
				id: number
				book_id: number
				member_id: number
				status: string
				ready_copy_id: number | null
			})[]
		>(
			`SELECT id, book_id, member_id, status, ready_copy_id
			 FROM reservations WHERE id = ? FOR UPDATE`,
			[input.reservationId],
		)
		const reservation = rows[0]
		if (reservation === undefined) {
			throw new NotFoundError('Reservasi tidak ditemukan')
		}
		const isStaff = input.actorRole === 'admin' || input.actorRole === 'petugas'
		if (!isStaff && reservation.member_id !== input.actorId) {
			throw new ConflictError('Reservasi ini milik anggota lain.')
		}
		if (reservation.status !== 'menunggu' && reservation.status !== 'siap') {
			throw new ConflictError(
				`Reservasi berstatus ${reservation.status} tidak bisa dibatalkan.`,
			)
		}
		await conn.query<ResultSetHeader>(
			"UPDATE reservations SET status = 'batal' WHERE id = ?",
			[reservation.id],
		)
		let reservationReadyFor: string | null = null
		if (reservation.status === 'siap' && reservation.ready_copy_id !== null) {
			// Eksemplar yang ditahan diteruskan ke antrean berikutnya.
			const [queue] = await conn.query<
				(RowDataPacket & { id: number; member_name: string })[]
			>(
				`SELECT r.id, u.full_name AS member_name
				 FROM reservations r JOIN users u ON u.id = r.member_id
				 WHERE r.book_id = ? AND r.status = 'menunggu' AND u.status = 'active'
				 ORDER BY r.reserved_at, r.id LIMIT 1 FOR UPDATE`,
				[reservation.book_id],
			)
			const next = queue[0]
			if (next !== undefined) {
				await conn.query<ResultSetHeader>(
					`UPDATE reservations SET status = 'siap',
					        ready_copy_id = ?, ready_until = ?
					 WHERE id = ?`,
					[reservation.ready_copy_id, reservationReadyUntil(now), next.id],
				)
				reservationReadyFor = next.member_name
			} else {
				await conn.query<ResultSetHeader>(
					"UPDATE copies SET status = 'tersedia' WHERE id = ?",
					[reservation.ready_copy_id],
				)
			}
		}
		return { cancelled: reservation.id, reservationReadyFor }
	})
}

/**
 * Batalkan reservasi menunggu/siap milik anggota nonaktif
 * (0.9.0): lulusan/hilang dari pusat tidak menyumbat antrean.
 * Pembatalan memakai cancelReservation yang sama dengan rute
 * petugas, jadi eksemplar siap diteruskan ke antrean aktif
 * berikutnya atau kembali tersedia. Diulang sampai bersih
 * karena promosi lama bisa saja sudah menunjuk anggota yang
 * kini nonaktif. Mengembalikan jumlah reservasi dibatalkan.
 */
export async function cancelReservationsOfDeactivatedMembers(
	pool: DbPool,
	now = new Date(),
): Promise<number> {
	let cancelled = 0
	for (let putaran = 0; putaran < 20; putaran++) {
		const [rows] = await pool.query<(RowDataPacket & { id: number })[]>(
			`SELECT r.id FROM reservations r
			 JOIN users u ON u.id = r.member_id
			 WHERE r.status IN ('menunggu', 'siap')
			   AND u.status = 'deactivated'
			 ORDER BY r.reserved_at, r.id LIMIT 200`,
		)
		if (rows.length === 0) break
		for (const row of rows) {
			try {
				await cancelReservation(pool, {
					reservationId: Number(row.id),
					actorId: 0,
					actorRole: 'admin',
					now,
				})
				cancelled++
			} catch {
				// Sudah dibatalkan/diambil jalur lain di tengah jalan;
				// putaran berikutnya memastikan sisanya bersih.
			}
		}
	}
	return cancelled
}

export type { LoanRow, RuleRow }
export { LOAN_SELECT, mapRule }
