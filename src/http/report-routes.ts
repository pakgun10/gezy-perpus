/**
 * Rute laporan + notifikasi /api/v1 (0.5.0).
 *
 * Laporan khusus admin/petugas (keputusan cakupan 0.5.0: guru
 * melihat pinjaman kelas lewat daftar anggota yang sudah ada,
 * bukan laporan global). Semua laporan menerima rentang
 * ?from=YYYY-MM-DD&to=YYYY-MM-DD (bawaan bulan berjalan
 * Asia/Jakarta), daftar berpaginasi, dan pasangan .csv untuk
 * unduhan (tanpa paginasi, maks 5000 baris).
 *
 * GET /api/v1/reports/summary          kartu ringkasan rentang
 * GET /api/v1/reports/active-loans     pinjaman aktif (pinjam di rentang)
 * GET /api/v1/reports/overdue          pinjaman terlambat
 * GET /api/v1/reports/popular          buku terpopuler rentang
 * GET /api/v1/reports/by-class         sirkulasi per kelas
 * GET /api/v1/reports/fines            denda rentang + ringkasan
 * GET /api/v1/reports/collection       koleksi per jenis + kategori
 * (masing-masing juga .csv, mis. /api/v1/reports/fines.csv)
 *
 * Notifikasi milik sendiri, semua peran:
 * GET  /api/v1/my/notifications        daftar + jumlah belum dibaca
 * POST /api/v1/my/notifications/:id/read
 * POST /api/v1/my/notifications/read-all
 */

import { Elysia } from 'elysia'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { Role } from '../auth/gezylogin.js'
import type { SessionService } from '../auth/sessions.js'
import { jakartaDateKey, overdueDays } from '../circulation/circulation.js'
import type { DbPool } from '../db/pool.js'
import {
	buildCsv,
	type DateRange,
	parseDateRange,
	sortClassCirculation,
	summarizeFines,
} from '../reports/reports.js'
import { ValidationError } from './errors.js'
import { requireRole, resolvePrincipal } from './principal.js'

const STAFF: readonly Role[] = ['admin', 'petugas']
const STAFF_MESSAGE = 'Laporan khusus admin dan petugas'
const CSV_MAX_ROWS = 5000

function intParam(value: unknown, fallback: number, max: number): number {
	const n = Number(value)
	if (!Number.isInteger(n) || n < 1) return fallback
	return Math.min(n, max)
}

function iso(value: Date | string | null): string | null {
	if (value === null) return null
	return value instanceof Date
		? value.toISOString()
		: new Date(value).toISOString()
}

function csvResponse(filename: string, text: string): Response {
	return new Response(text, {
		headers: {
			'content-type': 'text/csv; charset=utf-8',
			'content-disposition': `attachment; filename="${filename}"`,
		},
	})
}

interface ReportLoanRow extends RowDataPacket {
	id: number
	title: string
	barcode: string
	collection_type_name: string
	member_name: string
	member_username: string | null
	class_name: string | null
	borrowed_at: Date | string
	due_at: Date | string
	renewals_used: number
}

const REPORT_LOAN_SELECT = `SELECT l.id, b.title, cp.barcode,
		t.name AS collection_type_name,
		u.full_name AS member_name, u.username AS member_username,
		c.name AS class_name, l.borrowed_at, l.due_at, l.renewals_used
	FROM loans l
	JOIN copies cp ON cp.id = l.copy_id
	JOIN books b ON b.id = cp.book_id
	JOIN collection_types t ON t.id = b.collection_type_id
	JOIN users u ON u.id = l.member_id
	LEFT JOIN enrollments e
	  ON e.student_id = u.id AND e.status = 'active' AND e.term_id = (SELECT MAX(id) FROM terms)
	LEFT JOIN classes c ON c.id = e.class_id`

function mapReportLoan(r: ReportLoanRow, now = new Date()) {
	const dueAt = new Date(r.due_at)
	return {
		id: r.id,
		title: r.title,
		barcode: r.barcode,
		collectionTypeName: r.collection_type_name,
		memberName: r.member_name,
		memberUsername: r.member_username,
		className: r.class_name,
		borrowedAt: iso(r.borrowed_at),
		dueAt: dueAt.toISOString(),
		renewalsUsed: Number(r.renewals_used),
		overdueDays: overdueDays(dueAt, now),
	}
}

const LOAN_CSV_HEADERS = [
	'judul',
	'barcode',
	'jenis_koleksi',
	'anggota',
	'username',
	'kelas',
	'tanggal_pinjam',
	'jatuh_tempo',
	'perpanjangan',
	'hari_terlambat',
] as const

function loanCsvRows(rows: ReportLoanRow[]) {
	return rows.map((r) => {
		const loan = mapReportLoan(r)
		return [
			loan.title,
			loan.barcode,
			loan.collectionTypeName,
			loan.memberName,
			loan.memberUsername,
			loan.className,
			jakartaDateKey(new Date(r.borrowed_at)),
			jakartaDateKey(new Date(r.due_at)),
			loan.renewalsUsed,
			loan.overdueDays,
		]
	})
}

export function createReportApp(pool: DbPool, sessions: SessionService) {
	async function staff(request: Request) {
		const principal = await resolvePrincipal(pool, sessions, request)
		requireRole(principal, STAFF, STAFF_MESSAGE)
		return principal
	}

	async function loanReport(
		query: Record<string, unknown>,
		overdueOnly: boolean,
		csv: boolean,
	) {
		const range = parseDateRange(query)
		const where = [
			"l.status = 'aktif'",
			'l.borrowed_at >= ?',
			'l.borrowed_at <= ?',
		]
		const params: unknown[] = [range.fromInstant, range.toInstant]
		if (overdueOnly) {
			where.push('l.due_at < ?')
			params.push(new Date())
		}
		const whereSql = `WHERE ${where.join(' AND ')}`
		if (csv) {
			const [rows] = await pool.query<ReportLoanRow[]>(
				`${REPORT_LOAN_SELECT} ${whereSql}
				 ORDER BY l.due_at, l.id LIMIT ?`,
				[...params, CSV_MAX_ROWS],
			)
			return csvResponse(
				`${overdueOnly ? 'terlambat' : 'pinjaman-aktif'}-${range.from}-${range.to}.csv`,
				buildCsv(LOAN_CSV_HEADERS, loanCsvRows(rows)),
			)
		}
		const page = intParam(query.page, 1, 100000)
		const pageSize = intParam(query.pageSize, 25, 100)
		const [countRows] = await pool.query<(RowDataPacket & { total: number })[]>(
			`SELECT COUNT(*) AS total FROM loans l ${whereSql}`,
			params,
		)
		const total = Number(countRows[0]?.total ?? 0)
		const [rows] = await pool.query<ReportLoanRow[]>(
			`${REPORT_LOAN_SELECT} ${whereSql}
			 ORDER BY l.due_at, l.id LIMIT ? OFFSET ?`,
			[...params, pageSize, (page - 1) * pageSize],
		)
		return {
			range: { from: range.from, to: range.to },
			loans: rows.map((r) => mapReportLoan(r)),
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize)),
		}
	}

	interface PopularRow extends RowDataPacket {
		book_id: number
		title: string
		author: string | null
		collection_type_name: string
		category_name: string | null
		borrowed: number
	}

	async function popularReport(query: Record<string, unknown>, csv: boolean) {
		const range = parseDateRange(query)
		const page = intParam(query.page, 1, 100000)
		const pageSize = csv ? CSV_MAX_ROWS : intParam(query.pageSize, 25, 100)
		const base = `FROM loans l
			JOIN copies cp ON cp.id = l.copy_id
			JOIN books b ON b.id = cp.book_id
			JOIN collection_types t ON t.id = b.collection_type_id
			LEFT JOIN categories cat ON cat.id = b.category_id
			WHERE l.borrowed_at >= ? AND l.borrowed_at <= ?`
		const params = [range.fromInstant, range.toInstant]
		const [rows] = await pool.query<PopularRow[]>(
			`SELECT b.id AS book_id, b.title, b.author,
			        t.name AS collection_type_name,
			        cat.name AS category_name, COUNT(*) AS borrowed
			 ${base}
			 GROUP BY b.id, b.title, b.author, t.name, cat.name
			 ORDER BY borrowed DESC, b.title
			 LIMIT ? OFFSET ?`,
			[...params, pageSize, csv ? 0 : (page - 1) * pageSize],
		)
		if (csv) {
			return csvResponse(
				`buku-terpopuler-${range.from}-${range.to}.csv`,
				buildCsv(
					['judul', 'penulis', 'jenis_koleksi', 'kategori', 'kali_dipinjam'],
					rows.map((r) => [
						r.title,
						r.author,
						r.collection_type_name,
						r.category_name,
						Number(r.borrowed),
					]),
				),
			)
		}
		const [countRows] = await pool.query<(RowDataPacket & { total: number })[]>(
			`SELECT COUNT(DISTINCT cp.book_id) AS total ${base}`,
			params,
		)
		const total = Number(countRows[0]?.total ?? 0)
		return {
			range: { from: range.from, to: range.to },
			books: rows.map((r) => ({
				bookId: r.book_id,
				title: r.title,
				author: r.author,
				collectionTypeName: r.collection_type_name,
				categoryName: r.category_name,
				borrowed: Number(r.borrowed),
			})),
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize)),
		}
	}

	interface ClassRow extends RowDataPacket {
		class_name: string
		borrowed: number
		returned: number
		overdue: number
	}

	async function byClassReport(query: Record<string, unknown>, csv: boolean) {
		const range: DateRange = parseDateRange(query)
		// Kelas dari enrolmen aktif anggota peminjam; pinjam/kembali
		// dihitung dalam rentang, terlambat adalah keadaan sekarang.
		const [rows] = await pool.query<ClassRow[]>(
			`SELECT c.name AS class_name,
				SUM(CASE WHEN l.borrowed_at >= ? AND l.borrowed_at <= ?
					THEN 1 ELSE 0 END) AS borrowed,
				SUM(CASE WHEN l.returned_at >= ? AND l.returned_at <= ?
					THEN 1 ELSE 0 END) AS returned,
				SUM(CASE WHEN l.status = 'aktif' AND l.due_at < ?
					THEN 1 ELSE 0 END) AS overdue
			 FROM classes c
			 JOIN enrollments e
			   ON e.class_id = c.id AND e.status = 'active'
			 LEFT JOIN loans l ON l.member_id = e.student_id
			 WHERE c.term_id = (SELECT MAX(id) FROM terms)
			 GROUP BY c.id, c.name`,
			[
				range.fromInstant,
				range.toInstant,
				range.fromInstant,
				range.toInstant,
				new Date(),
			],
		)
		const classes = sortClassCirculation(
			rows.map((r) => ({
				className: r.class_name,
				borrowed: Number(r.borrowed ?? 0),
				returned: Number(r.returned ?? 0),
				overdue: Number(r.overdue ?? 0),
			})),
		)
		if (csv) {
			return csvResponse(
				`sirkulasi-per-kelas-${range.from}-${range.to}.csv`,
				buildCsv(
					['kelas', 'dipinjam', 'dikembalikan', 'terlambat'],
					classes.map((c) => [c.className, c.borrowed, c.returned, c.overdue]),
				),
			)
		}
		return { range: { from: range.from, to: range.to }, classes }
	}

	interface FineReportRow extends RowDataPacket {
		id: number
		title: string
		barcode: string
		member_name: string
		member_username: string | null
		class_name: string | null
		returned_at: Date | string
		fine_amount: number
		fine_paid_at: Date | string | null
		fine_waived_at: Date | string | null
		fine_waive_note: string | null
	}

	async function finesReport(query: Record<string, unknown>, csv: boolean) {
		const range = parseDateRange(query)
		const whereSql = `WHERE l.status = 'kembali'
			AND l.fine_amount > 0
			AND l.returned_at >= ? AND l.returned_at <= ?`
		const params = [range.fromInstant, range.toInstant]
		const select = `SELECT l.id, b.title, cp.barcode,
				u.full_name AS member_name, u.username AS member_username,
				c.name AS class_name, l.returned_at, l.fine_amount,
				l.fine_paid_at, l.fine_waived_at, l.fine_waive_note
			FROM loans l
			JOIN copies cp ON cp.id = l.copy_id
			JOIN books b ON b.id = cp.book_id
			JOIN users u ON u.id = l.member_id
			LEFT JOIN enrollments e
			  ON e.student_id = u.id AND e.status = 'active' AND e.term_id = (SELECT MAX(id) FROM terms)
			LEFT JOIN classes c ON c.id = e.class_id`
		const [allRows] = await pool.query<FineReportRow[]>(
			`${select} ${whereSql} ORDER BY l.returned_at DESC, l.id DESC LIMIT ?`,
			[...params, CSV_MAX_ROWS],
		)
		const summary = summarizeFines(
			allRows.map((r) => ({
				fineAmount: Number(r.fine_amount),
				finePaidAt: iso(r.fine_paid_at),
				fineWaivedAt: iso(r.fine_waived_at),
			})),
		)
		if (csv) {
			return csvResponse(
				`denda-${range.from}-${range.to}.csv`,
				buildCsv(
					[
						'judul',
						'barcode',
						'anggota',
						'username',
						'kelas',
						'tanggal_kembali',
						'denda',
						'status_denda',
						'catatan_bebas',
					],
					allRows.map((r) => [
						r.title,
						r.barcode,
						r.member_name,
						r.member_username,
						r.class_name,
						jakartaDateKey(new Date(r.returned_at)),
						Number(r.fine_amount),
						r.fine_paid_at !== null
							? 'lunas'
							: r.fine_waived_at !== null
								? 'dibebaskan'
								: 'tertagih',
						r.fine_waive_note,
					]),
				),
			)
		}
		const page = intParam(query.page, 1, 100000)
		const pageSize = intParam(query.pageSize, 25, 100)
		const total = allRows.length
		return {
			range: { from: range.from, to: range.to },
			summary,
			fines: allRows.slice((page - 1) * pageSize, page * pageSize).map((r) => ({
				id: r.id,
				title: r.title,
				barcode: r.barcode,
				memberName: r.member_name,
				memberUsername: r.member_username,
				className: r.class_name,
				returnedAt: iso(r.returned_at),
				fineAmount: Number(r.fine_amount),
				finePaidAt: iso(r.fine_paid_at),
				fineWaivedAt: iso(r.fine_waived_at),
				fineWaiveNote: r.fine_waive_note,
			})),
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize)),
		}
	}

	interface CollectionRow extends RowDataPacket {
		name: string
		titles: number
		copies: number
		available: number
		borrowed: number
		reserved: number
		damaged: number
		lost: number
	}

	async function collectionReport(
		query: Record<string, unknown>,
		csv: boolean,
	) {
		const range = parseDateRange(query)
		const aggregate = (join: string, group: string) =>
			pool.query<CollectionRow[]>(
				`SELECT ${group} AS name,
					COUNT(DISTINCT b.id) AS titles,
					COUNT(cp.id) AS copies,
					SUM(CASE WHEN cp.status = 'tersedia'
						AND cp.\`condition\` = 'baik' THEN 1 ELSE 0 END) AS available,
					SUM(CASE WHEN cp.status = 'dipinjam' THEN 1 ELSE 0 END) AS borrowed,
					SUM(CASE WHEN cp.status = 'direservasi' THEN 1 ELSE 0 END) AS reserved,
					SUM(CASE WHEN cp.\`condition\` = 'rusak' THEN 1 ELSE 0 END) AS damaged,
					SUM(CASE WHEN cp.\`condition\` = 'hilang' THEN 1 ELSE 0 END) AS lost
				 ${join}
				 GROUP BY ${group}
				 ORDER BY name`,
			)
		const [byType] = await aggregate(
			`FROM collection_types t
			 LEFT JOIN books b ON b.collection_type_id = t.id
			 LEFT JOIN copies cp ON cp.book_id = b.id`,
			't.name',
		)
		const [byCategory] = await aggregate(
			`FROM books b
			 LEFT JOIN categories cat ON cat.id = b.category_id
			 LEFT JOIN copies cp ON cp.book_id = b.id`,
			"COALESCE(cat.name, 'Tanpa kategori')",
		)
		const map = (rows: CollectionRow[]) =>
			rows.map((r) => ({
				name: r.name,
				titles: Number(r.titles ?? 0),
				copies: Number(r.copies ?? 0),
				available: Number(r.available ?? 0),
				borrowed: Number(r.borrowed ?? 0),
				reserved: Number(r.reserved ?? 0),
				damaged: Number(r.damaged ?? 0),
				lost: Number(r.lost ?? 0),
			}))
		if (csv) {
			const headers = [
				'kelompok',
				'nama',
				'judul',
				'eksemplar',
				'tersedia',
				'dipinjam',
				'direservasi',
				'rusak',
				'hilang',
			]
			const rows = [
				...map(byType).map((r) => [
					'jenis_koleksi',
					r.name,
					r.titles,
					r.copies,
					r.available,
					r.borrowed,
					r.reserved,
					r.damaged,
					r.lost,
				]),
				...map(byCategory).map((r) => [
					'kategori',
					r.name,
					r.titles,
					r.copies,
					r.available,
					r.borrowed,
					r.reserved,
					r.damaged,
					r.lost,
				]),
			]
			return csvResponse(
				`koleksi-${range.from}-${range.to}.csv`,
				buildCsv(headers, rows),
			)
		}
		return {
			range: { from: range.from, to: range.to },
			byType: map(byType),
			byCategory: map(byCategory),
		}
	}

	async function summaryReport(query: Record<string, unknown>) {
		const range = parseDateRange(query)
		const now = new Date()
		const [rows] = await pool.query<
			(RowDataPacket & {
				borrowed: number
				returned: number
				active: number
				overdue: number
				fine_billed: number | null
				fine_paid: number | null
				fine_waived: number | null
			})[]
		>(
			`SELECT
				(SELECT COUNT(*) FROM loans
				 WHERE borrowed_at >= ? AND borrowed_at <= ?) AS borrowed,
				(SELECT COUNT(*) FROM loans
				 WHERE returned_at >= ? AND returned_at <= ?) AS returned,
				(SELECT COUNT(*) FROM loans WHERE status = 'aktif') AS active,
				(SELECT COUNT(*) FROM loans
				 WHERE status = 'aktif' AND due_at < ?) AS overdue,
				(SELECT SUM(fine_amount) FROM loans
				 WHERE status = 'kembali' AND fine_amount > 0
				   AND fine_paid_at IS NULL AND fine_waived_at IS NULL
				   AND returned_at >= ? AND returned_at <= ?) AS fine_billed,
				(SELECT SUM(fine_amount) FROM loans
				 WHERE fine_paid_at >= ? AND fine_paid_at <= ?) AS fine_paid,
				(SELECT SUM(fine_amount) FROM loans
				 WHERE fine_waived_at >= ? AND fine_waived_at <= ?) AS fine_waived`,
			[
				range.fromInstant,
				range.toInstant,
				range.fromInstant,
				range.toInstant,
				now,
				range.fromInstant,
				range.toInstant,
				range.fromInstant,
				range.toInstant,
				range.fromInstant,
				range.toInstant,
			],
		)
		const row = rows[0]
		return {
			range: { from: range.from, to: range.to },
			borrowed: Number(row?.borrowed ?? 0),
			returned: Number(row?.returned ?? 0),
			active: Number(row?.active ?? 0),
			overdue: Number(row?.overdue ?? 0),
			fineBilled: Number(row?.fine_billed ?? 0),
			finePaid: Number(row?.fine_paid ?? 0),
			fineWaived: Number(row?.fine_waived ?? 0),
		}
	}

	return new Elysia()
		.get('/api/v1/reports/summary', async ({ request, query }) => {
			await staff(request)
			return summaryReport(query)
		})
		.get('/api/v1/reports/active-loans', async ({ request, query }) => {
			await staff(request)
			return loanReport(query, false, false)
		})
		.get('/api/v1/reports/active-loans.csv', async ({ request, query }) => {
			await staff(request)
			return loanReport(query, false, true)
		})
		.get('/api/v1/reports/overdue', async ({ request, query }) => {
			await staff(request)
			return loanReport(query, true, false)
		})
		.get('/api/v1/reports/overdue.csv', async ({ request, query }) => {
			await staff(request)
			return loanReport(query, true, true)
		})
		.get('/api/v1/reports/popular', async ({ request, query }) => {
			await staff(request)
			return popularReport(query, false)
		})
		.get('/api/v1/reports/popular.csv', async ({ request, query }) => {
			await staff(request)
			return popularReport(query, true)
		})
		.get('/api/v1/reports/by-class', async ({ request, query }) => {
			await staff(request)
			return byClassReport(query, false)
		})
		.get('/api/v1/reports/by-class.csv', async ({ request, query }) => {
			await staff(request)
			return byClassReport(query, true)
		})
		.get('/api/v1/reports/fines', async ({ request, query }) => {
			await staff(request)
			return finesReport(query, false)
		})
		.get('/api/v1/reports/fines.csv', async ({ request, query }) => {
			await staff(request)
			return finesReport(query, true)
		})
		.get('/api/v1/reports/collection', async ({ request, query }) => {
			await staff(request)
			return collectionReport(query, false)
		})
		.get('/api/v1/reports/collection.csv', async ({ request, query }) => {
			await staff(request)
			return collectionReport(query, true)
		})
		.get('/api/v1/my/notifications', async ({ request, query }) => {
			const principal = await resolvePrincipal(pool, sessions, request)
			const page = intParam(query.page, 1, 100000)
			const pageSize = intParam(query.pageSize, 25, 100)
			const [countRows] = await pool.query<
				(RowDataPacket & { total: number; unread: number })[]
			>(
				`SELECT COUNT(*) AS total,
				        SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread
				 FROM notifications WHERE user_id = ?`,
				[principal.id],
			)
			const [rows] = await pool.query<
				(RowDataPacket & {
					id: number
					type: string
					title: string
					body: string
					loan_id: number | null
					reservation_id: number | null
					is_read: number
					created_at: Date | string
				})[]
			>(
				`SELECT id, type, title, body, loan_id, reservation_id,
				        is_read, created_at
				 FROM notifications WHERE user_id = ?
				 ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
				[principal.id, pageSize, (page - 1) * pageSize],
			)
			const total = Number(countRows[0]?.total ?? 0)
			return {
				notifications: rows.map((r) => ({
					id: r.id,
					type: r.type,
					title: r.title,
					body: r.body,
					loanId: r.loan_id,
					reservationId: r.reservation_id,
					isRead: Number(r.is_read) === 1,
					createdAt: iso(r.created_at),
				})),
				unread: Number(countRows[0]?.unread ?? 0),
				page,
				pageSize,
				total,
				totalPages: Math.max(1, Math.ceil(total / pageSize)),
			}
		})
		.post('/api/v1/my/notifications/read-all', async ({ request }) => {
			const principal = await resolvePrincipal(pool, sessions, request)
			const [result] = await pool.query<ResultSetHeader>(
				`UPDATE notifications SET is_read = 1, read_at = NOW()
				 WHERE user_id = ? AND is_read = 0`,
				[principal.id],
			)
			return { marked: result.affectedRows }
		})
		.post('/api/v1/my/notifications/:id/read', async ({ request, params }) => {
			const principal = await resolvePrincipal(pool, sessions, request)
			const id = Number(params.id)
			if (!Number.isInteger(id) || id < 1) {
				throw new ValidationError('Id notifikasi tidak sah')
			}
			const [result] = await pool.query<ResultSetHeader>(
				`UPDATE notifications SET is_read = 1, read_at = NOW()
				 WHERE id = ? AND user_id = ? AND is_read = 0`,
				[id, principal.id],
			)
			return { marked: result.affectedRows }
		})
}
