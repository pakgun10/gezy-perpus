/**
 * Rute sirkulasi /api/v1 (0.4.0) — semua butuh sesi.
 *
 * Transaksi (pinjam/kembali/perpanjang/denda): admin/petugas.
 * Anggota (semua peran) melihat pinjaman + reservasi sendiri dan
 * membuat/membatalkan reservasinya sendiri.
 *
 * POST   /api/v1/loans                 pinjam (barcode + anggota)
 * POST   /api/v1/returns               kembali via barcode
 * POST   /api/v1/loans/:id/return      kembali via id pinjaman
 * POST   /api/v1/renewals              perpanjang via barcode
 * POST   /api/v1/loans/:id/renew       perpanjang via id
 * POST   /api/v1/loans/:id/fine/pay    denda lunas (petugas/admin)
 * POST   /api/v1/loans/:id/fine/waive  denda dibebaskan + catatan
 * GET    /api/v1/loans                 daftar (petugas/admin)
 * GET    /api/v1/my/loans              pinjaman saya
 * GET    /api/v1/members/:id/loans     pinjaman anggota (petugas)
 * GET    /api/v1/circulation/members   cari anggota + kuota/denda
 * POST   /api/v1/reservations          reservasi buku (sendiri)
 * DELETE /api/v1/reservations/:id      batalkan (sendiri/petugas)
 * GET    /api/v1/my/reservations       reservasi saya
 * GET    /api/v1/reservations          antrean (petugas/admin)
 */

import { Elysia } from 'elysia'
import type { RowDataPacket } from 'mysql2/promise'
import type { Role } from '../auth/gezylogin.js'
import type { SessionService } from '../auth/sessions.js'
import {
	validateBarcode,
	validateBorrow,
	validateReservation,
	validateWaiveNote,
} from '../circulation/circulation.js'
import {
	borrowCopy,
	cancelReservation,
	createReservation,
	LOAN_SELECT,
	type LoanRow,
	listReservations,
	mapLoan,
	memberSummary,
	renewLoan,
	returnLoan,
	settleFine,
} from '../circulation/service.js'
import type { DbPool } from '../db/pool.js'
import { NotFoundError, ValidationError } from './errors.js'
import { requireRole, resolvePrincipal } from './principal.js'

const STAFF: readonly Role[] = ['admin', 'petugas']
const STAFF_MESSAGE = 'Transaksi sirkulasi khusus admin dan petugas'

function intParam(value: unknown, fallback: number, max: number): number {
	const n = Number(value)
	if (!Number.isInteger(n) || n < 1) return fallback
	return Math.min(n, max)
}

function idParam(value: string, label: string): number {
	const id = Number(value)
	if (!Number.isInteger(id) || id < 1) {
		throw new ValidationError(`Id ${label} tidak sah`)
	}
	return id
}

function likePattern(search: string): string {
	return `%${search.replace(/[%_\\]/g, '\\$&')}%`
}

async function listLoans(
	pool: DbPool,
	where: string[],
	params: unknown[],
	page: number,
	pageSize: number,
) {
	const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
	const fromSql = `FROM loans l
		JOIN copies cp ON cp.id = l.copy_id
		JOIN books b ON b.id = cp.book_id
		JOIN users u ON u.id = l.member_id
		LEFT JOIN enrollments e
		  ON e.student_id = u.id AND e.status = 'active' AND e.term_id = (SELECT MAX(id) FROM terms)`
	const [countRows] = await pool.query<(RowDataPacket & { total: number })[]>(
		`SELECT COUNT(*) AS total ${fromSql} ${whereSql}`,
		params,
	)
	const total = Number(countRows[0]?.total ?? 0)
	const [rows] = await pool.query<LoanRow[]>(
		`${LOAN_SELECT} ${whereSql}
		 ORDER BY l.status = 'aktif' DESC, l.due_at, l.id DESC
		 LIMIT ? OFFSET ?`,
		[...params, pageSize, (page - 1) * pageSize],
	)
	return {
		loans: rows.map((r) => mapLoan(r)),
		page,
		pageSize,
		total,
		totalPages: Math.max(1, Math.ceil(total / pageSize)),
	}
}

function loanStatusWhere(
	status: string,
	where: string[],
	params: unknown[],
): void {
	if (status === '') return
	if (status === 'aktif' || status === 'kembali') {
		where.push('l.status = ?')
		params.push(status)
	} else if (status === 'terlambat') {
		where.push("l.status = 'aktif' AND l.due_at < NOW()")
	} else if (status === 'denda') {
		where.push(
			`l.status = 'kembali' AND l.fine_amount > 0
			 AND l.fine_paid_at IS NULL AND l.fine_waived_at IS NULL`,
		)
	} else {
		throw new ValidationError(`Status pinjaman tidak dikenal: ${status}`)
	}
}

export function createCirculationApp(pool: DbPool, sessions: SessionService) {
	const principal = (request: Request) =>
		resolvePrincipal(pool, sessions, request)
	const staff = async (request: Request) => {
		const p = await principal(request)
		requireRole(p, STAFF, STAFF_MESSAGE)
		return p
	}

	return new Elysia()
		.post('/api/v1/loans', async ({ request, body, set }) => {
			const p = await staff(request)
			const input = validateBorrow(body)
			const result = await borrowCopy(pool, { ...input, actorId: p.id })
			set.status = 201
			return result
		})
		.post('/api/v1/returns', async ({ request, body }) => {
			const p = await staff(request)
			return returnLoan(pool, {
				barcode: validateBarcode(body),
				actorId: p.id,
			})
		})
		.post('/api/v1/loans/:id/return', async ({ request, params }) => {
			const p = await staff(request)
			return returnLoan(pool, {
				loanId: idParam(params.id, 'pinjaman'),
				actorId: p.id,
			})
		})
		.post('/api/v1/renewals', async ({ request, body }) => {
			await staff(request)
			return renewLoan(pool, { barcode: validateBarcode(body) })
		})
		.post('/api/v1/loans/:id/renew', async ({ request, params }) => {
			await staff(request)
			return renewLoan(pool, { loanId: idParam(params.id, 'pinjaman') })
		})
		.post('/api/v1/loans/:id/fine/pay', async ({ request, params }) => {
			const p = await staff(request)
			return settleFine(pool, {
				loanId: idParam(params.id, 'pinjaman'),
				actorId: p.id,
				action: 'pay',
			})
		})
		.post('/api/v1/loans/:id/fine/waive', async ({ request, params, body }) => {
			const p = await staff(request)
			const note = validateWaiveNote(body)
			return settleFine(pool, {
				loanId: idParam(params.id, 'pinjaman'),
				actorId: p.id,
				action: 'waive',
				note,
			})
		})
		.get('/api/v1/loans', async ({ request, query }) => {
			await staff(request)
			const where: string[] = []
			const params: unknown[] = []
			loanStatusWhere(
				typeof query.status === 'string' ? query.status : '',
				where,
				params,
			)
			const memberId = Number(query.memberId)
			if (Number.isInteger(memberId) && memberId > 0) {
				where.push('l.member_id = ?')
				params.push(memberId)
			}
			const classId = Number(query.classId)
			if (Number.isInteger(classId) && classId > 0) {
				where.push('e.class_id = ?')
				params.push(classId)
			}
			const search = typeof query.search === 'string' ? query.search.trim() : ''
			if (search !== '') {
				where.push(
					'(u.full_name LIKE ? OR u.username LIKE ? OR b.title LIKE ? OR cp.barcode LIKE ?)',
				)
				const pattern = likePattern(search)
				params.push(pattern, pattern, pattern, pattern)
			}
			return listLoans(
				pool,
				where,
				params,
				intParam(query.page, 1, 100000),
				intParam(query.pageSize, 25, 100),
			)
		})
		.get('/api/v1/my/loans', async ({ request, query }) => {
			const p = await principal(request)
			const where: string[] = ['l.member_id = ?']
			const params: unknown[] = [p.id]
			loanStatusWhere(
				typeof query.status === 'string' ? query.status : '',
				where,
				params,
			)
			return listLoans(
				pool,
				where,
				params,
				intParam(query.page, 1, 100000),
				intParam(query.pageSize, 25, 100),
			)
		})
		.get('/api/v1/members/:id/loans', async ({ request, params, query }) => {
			await staff(request)
			const memberId = idParam(params.id, 'anggota')
			const summary = await memberSummary(pool, memberId)
			if (summary === null) {
				throw new NotFoundError('Anggota tidak ditemukan')
			}
			const where: string[] = ['l.member_id = ?']
			const paramsList: unknown[] = [memberId]
			loanStatusWhere(
				typeof query.status === 'string' ? query.status : '',
				where,
				paramsList,
			)
			const loans = await listLoans(
				pool,
				where,
				paramsList,
				intParam(query.page, 1, 100000),
				intParam(query.pageSize, 25, 100),
			)
			return { member: summary, ...loans }
		})
		.get('/api/v1/circulation/members', async ({ request, query }) => {
			await staff(request)
			const search = typeof query.search === 'string' ? query.search.trim() : ''
			if (search === '') {
				throw new ValidationError('Kata pencarian anggota wajib diisi')
			}
			const pattern = likePattern(search)
			const [rows] = await pool.query<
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
				 WHERE u.username = ? OR u.full_name LIKE ?
				    OR u.username LIKE ?
				 ORDER BY (u.username = ?) DESC, u.full_name
				 LIMIT 10`,
				[search, pattern, pattern, search],
			)
			const members = []
			for (const row of rows) {
				const summary = await memberSummary(pool, row.id)
				if (summary !== null) members.push(summary)
			}
			return { members }
		})
		.post('/api/v1/reservations', async ({ request, body, set }) => {
			const p = await principal(request)
			const input = validateReservation(body)
			const result = await createReservation(pool, {
				bookId: input.bookId,
				memberId: p.id,
			})
			set.status = 201
			return result
		})
		.delete('/api/v1/reservations/:id', async ({ request, params }) => {
			const p = await principal(request)
			return cancelReservation(pool, {
				reservationId: idParam(params.id, 'reservasi'),
				actorId: p.id,
				actorRole: p.role,
			})
		})
		.get('/api/v1/my/reservations', async ({ request, query }) => {
			const p = await principal(request)
			const page = intParam(query.page, 1, 100000)
			const pageSize = intParam(query.pageSize, 25, 100)
			const result = await listReservations(
				pool,
				"WHERE r.member_id = ? AND r.status IN ('menunggu', 'siap')",
				[p.id],
				pageSize,
				(page - 1) * pageSize,
			)
			return {
				...result,
				page,
				pageSize,
				totalPages: Math.max(1, Math.ceil(result.total / pageSize)),
			}
		})
		.get('/api/v1/reservations', async ({ request, query }) => {
			await staff(request)
			const status = typeof query.status === 'string' ? query.status : ''
			const where: string[] = []
			const params: unknown[] = []
			if (status !== '') {
				if (!['menunggu', 'siap', 'selesai', 'batal'].includes(status)) {
					throw new ValidationError(`Status reservasi tidak dikenal: ${status}`)
				}
				where.push('r.status = ?')
				params.push(status)
			} else {
				where.push("r.status IN ('menunggu', 'siap')")
			}
			const page = intParam(query.page, 1, 100000)
			const pageSize = intParam(query.pageSize, 25, 100)
			const result = await listReservations(
				pool,
				`WHERE ${where.join(' AND ')}`,
				params,
				pageSize,
				(page - 1) * pageSize,
			)
			return {
				...result,
				page,
				pageSize,
				totalPages: Math.max(1, Math.ceil(result.total / pageSize)),
			}
		})
}
