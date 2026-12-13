/**
 * Rute katalog /api/v1 (0.3.0) — semua butuh sesi.
 *
 * Baca (jenis koleksi, kategori, pencarian/detail buku): semua
 * peran login, termasuk murid. Tulis (CRUD jenis/kategori/buku/
 * eksemplar, impor CSV, ekspor, label): admin/petugas.
 *
 * Stok diturunkan dari copies: tersedia = status 'tersedia' dan
 * kondisi 'baik'. Eksemplar dipinjam/direservasi tidak bisa
 * dihapus; status 'dipinjam' tidak bisa diset manual (itu wilayah
 * sirkulasi 0.4.0).
 *
 * 0.5.1: tambah buku boleh sekalian jumlah eksemplar massal
 * (copies: {count, barcodePrefix}) dalam satu transaksi, dan
 * POST /books/:id/copies/bulk menambah stok judul yang sudah ada.
 * Barcode <awalan>-001… melanjutkan nomor awalan yang sama;
 * awalan kosong = BK<id buku>-001…
 */

import { Elysia } from 'elysia'
import type {
	PoolConnection,
	ResultSetHeader,
	RowDataPacket,
} from 'mysql2/promise'
import type { Role } from '../auth/gezylogin.js'
import type { SessionService } from '../auth/sessions.js'
import {
	type BookInput,
	type BulkCopiesInput,
	bookSearchWhere,
	type CollectionTypeInput,
	csvEscape,
	parseBookSearch,
	parseBulkCopies,
	planBulkBarcodes,
	planImport,
	validateBook,
	validateBulkCopies,
	validateCollectionType,
	validateCopy,
} from '../catalog/catalog.js'
import type { DbPool } from '../db/pool.js'
import { ConflictError, NotFoundError, ValidationError } from './errors.js'
import { requireRole, resolvePrincipal } from './principal.js'

const WRITERS: readonly Role[] = ['admin', 'petugas']
const WRITE_MESSAGE = 'Mengubah katalog khusus admin dan petugas'
export const MAX_IMPORT_BYTES = 1_000_000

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

interface CollectionTypeRow extends RowDataPacket {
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
	books: number
}

function mapCollectionType(r: CollectionTypeRow) {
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
		books: Number(r.books ?? 0),
	}
}

const COLLECTION_TYPE_SELECT = `SELECT t.*, COUNT(b.id) AS books
	FROM collection_types t LEFT JOIN books b ON b.collection_type_id = t.id`

async function getCollectionType(pool: DbPool, id: number) {
	const [rows] = await pool.query<CollectionTypeRow[]>(
		`${COLLECTION_TYPE_SELECT} WHERE t.id = ? GROUP BY t.id`,
		[id],
	)
	return rows[0]
}

function collectionTypeParams(t: CollectionTypeInput): unknown[] {
	return [
		t.code,
		t.name,
		t.loanDaysStudent,
		t.loanDaysStaff,
		t.loanUntilTermEnd ? 1 : 0,
		t.quotaStudent,
		t.quotaStaff,
		t.finePerDay,
		t.maxRenewals,
		t.isActive ? 1 : 0,
	]
}

function isDuplicate(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		(error as { code: unknown }).code === 'ER_DUP_ENTRY'
	)
}

interface BookRow extends RowDataPacket {
	id: number
	title: string
	author: string | null
	publisher: string | null
	year: number | null
	edition: string | null
	isbn: string | null
	category_id: number | null
	category_name: string | null
	collection_type_id: number
	collection_type_code: string
	collection_type_name: string
	shelf_location: string | null
	description: string | null
	cover_url: string | null
	total_copies: number
	available_copies: number
}

const BOOK_SELECT = `SELECT b.id, b.title, b.author, b.publisher, b.year,
		b.edition, b.isbn, b.category_id, c.name AS category_name,
		b.collection_type_id, t.code AS collection_type_code,
		t.name AS collection_type_name, b.shelf_location,
		b.description, b.cover_url,
		COUNT(cp.id) AS total_copies,
		SUM(CASE WHEN cp.status = 'tersedia' AND cp.\`condition\` = 'baik'
			THEN 1 ELSE 0 END) AS available_copies
	FROM books b
	JOIN collection_types t ON t.id = b.collection_type_id
	LEFT JOIN categories c ON c.id = b.category_id
	LEFT JOIN copies cp ON cp.book_id = b.id`

function mapBook(r: BookRow) {
	return {
		id: r.id,
		title: r.title,
		author: r.author,
		publisher: r.publisher,
		year: r.year === null ? null : Number(r.year),
		edition: r.edition,
		isbn: r.isbn,
		categoryId: r.category_id,
		categoryName: r.category_name,
		collectionTypeId: r.collection_type_id,
		collectionTypeCode: r.collection_type_code,
		collectionTypeName: r.collection_type_name,
		shelfLocation: r.shelf_location,
		description: r.description,
		coverUrl: r.cover_url,
		totalCopies: Number(r.total_copies ?? 0),
		availableCopies: Number(r.available_copies ?? 0),
	}
}

async function getBook(pool: DbPool, id: number) {
	const [rows] = await pool.query<BookRow[]>(
		`${BOOK_SELECT} WHERE b.id = ? GROUP BY b.id`,
		[id],
	)
	return rows[0]
}

function bookParams(b: BookInput): unknown[] {
	return [
		b.title,
		b.author,
		b.publisher,
		b.year,
		b.edition,
		b.isbn,
		b.categoryId,
		b.collectionTypeId,
		b.shelfLocation,
		b.description,
		b.coverUrl,
	]
}

const BOOK_COLUMNS = `title, author, publisher, year, edition, isbn,
	category_id, collection_type_id, shelf_location, description, cover_url`

async function assertBookRefs(pool: DbPool, book: BookInput): Promise<void> {
	const [types] = await pool.query<(RowDataPacket & { id: number })[]>(
		'SELECT id FROM collection_types WHERE id = ?',
		[book.collectionTypeId],
	)
	if (types[0] === undefined) {
		throw new ValidationError('Jenis koleksi tidak ditemukan')
	}
	if (book.categoryId !== null) {
		const [cats] = await pool.query<(RowDataPacket & { id: number })[]>(
			'SELECT id FROM categories WHERE id = ?',
			[book.categoryId],
		)
		if (cats[0] === undefined) {
			throw new ValidationError('Kategori tidak ditemukan')
		}
	}
}

interface CopyRow extends RowDataPacket {
	id: number
	book_id: number
	barcode: string
	condition: string
	status: string
	acquired_at: string | Date | null
	notes: string | null
}

function mapCopy(r: CopyRow) {
	return {
		id: r.id,
		bookId: r.book_id,
		barcode: r.barcode,
		condition: r.condition,
		status: r.status,
		acquiredAt:
			r.acquired_at === null
				? null
				: r.acquired_at instanceof Date
					? r.acquired_at.toISOString().slice(0, 10)
					: String(r.acquired_at).slice(0, 10),
		notes: r.notes,
	}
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

/**
 * Buat eksemplar massal dalam transaksi pemanggil: nomor urut
 * barcode melanjutkan awalan yang sama yang sudah ada, lalu satu
 * INSERT banyak baris. Bentrok unik (balapan petugas lain)
 * melempar ER_DUP_ENTRY dan pemanggil membatalkan seluruh
 * transaksi — tidak ada buku/eksemplar setengah jadi.
 */
async function insertBulkCopies(
	conn: PoolConnection,
	bookId: number,
	input: BulkCopiesInput,
): Promise<string[]> {
	const prefix = input.barcodePrefix ?? `BK${bookId}`
	const [rows] = await conn.query<(RowDataPacket & { barcode: string })[]>(
		'SELECT barcode FROM copies WHERE barcode LIKE ?',
		[`${prefix}-%`],
	)
	const barcodes = planBulkBarcodes({
		count: input.count,
		barcodePrefix: input.barcodePrefix,
		bookId,
		existingBarcodes: rows.map((r) => r.barcode),
	})
	const values = barcodes.map(() => "(?, ?, 'baik', 'tersedia')").join(', ')
	const params = barcodes.flatMap((barcode) => [bookId, barcode])
	await conn.query<ResultSetHeader>(
		`INSERT INTO copies (book_id, barcode, \`condition\`, status)
		 VALUES ${values}`,
		params,
	)
	return barcodes
}

export function createCatalogApp(pool: DbPool, sessions: SessionService) {
	const principal = (request: Request) =>
		resolvePrincipal(pool, sessions, request)
	const writer = async (request: Request) => {
		const p = await principal(request)
		requireRole(p, WRITERS, WRITE_MESSAGE)
		return p
	}

	return (
		new Elysia()
			// --- Jenis koleksi -------------------------------------------------
			.get('/api/v1/collection-types', async ({ request }) => {
				await principal(request)
				const [rows] = await pool.query<CollectionTypeRow[]>(
					`${COLLECTION_TYPE_SELECT} GROUP BY t.id ORDER BY t.name`,
				)
				return { collectionTypes: rows.map(mapCollectionType) }
			})
			.post('/api/v1/collection-types', async ({ request, body, set }) => {
				await writer(request)
				const input = validateCollectionType(body)
				try {
					const [result] = await pool.query<ResultSetHeader>(
						`INSERT INTO collection_types
						(code, name, loan_days_student, loan_days_staff,
						 loan_until_term_end, quota_student, quota_staff,
						 fine_per_day, max_renewals, is_active)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						collectionTypeParams(input),
					)
					set.status = 201
					const row = await getCollectionType(pool, result.insertId)
					return { collectionType: row ? mapCollectionType(row) : null }
				} catch (error) {
					if (isDuplicate(error)) {
						throw new ConflictError(
							`Kode jenis koleksi sudah dipakai: ${input.code}`,
						)
					}
					throw error
				}
			})
			.patch(
				'/api/v1/collection-types/:id',
				async ({ request, params, body }) => {
					await writer(request)
					const id = idParam(params.id, 'jenis koleksi')
					if ((await getCollectionType(pool, id)) === undefined) {
						throw new NotFoundError('Jenis koleksi tidak ditemukan')
					}
					const input = validateCollectionType(body)
					try {
						await pool.query<ResultSetHeader>(
							`UPDATE collection_types SET code = ?, name = ?,
						loan_days_student = ?, loan_days_staff = ?,
						loan_until_term_end = ?, quota_student = ?,
						quota_staff = ?, fine_per_day = ?, max_renewals = ?,
						is_active = ?
					 WHERE id = ?`,
							[...collectionTypeParams(input), id],
						)
					} catch (error) {
						if (isDuplicate(error)) {
							throw new ConflictError(
								`Kode jenis koleksi sudah dipakai: ${input.code}`,
							)
						}
						throw error
					}
					const row = await getCollectionType(pool, id)
					return { collectionType: row ? mapCollectionType(row) : null }
				},
			)
			.delete('/api/v1/collection-types/:id', async ({ request, params }) => {
				await writer(request)
				const id = idParam(params.id, 'jenis koleksi')
				const row = await getCollectionType(pool, id)
				if (row === undefined) {
					throw new NotFoundError('Jenis koleksi tidak ditemukan')
				}
				if (Number(row.books) > 0) {
					throw new ConflictError(
						'Jenis koleksi masih dipakai buku; nonaktifkan saja (isActive=false)',
					)
				}
				await pool.query<ResultSetHeader>(
					'DELETE FROM collection_types WHERE id = ?',
					[id],
				)
				return { deleted: id }
			})
			// --- Kategori --------------------------------------------------------
			.get('/api/v1/categories', async ({ request }) => {
				await principal(request)
				const [rows] = await pool.query<
					(RowDataPacket & { id: number; name: string; books: number })[]
				>(
					`SELECT c.id, c.name, COUNT(b.id) AS books
				 FROM categories c LEFT JOIN books b ON b.category_id = c.id
				 GROUP BY c.id ORDER BY c.name`,
				)
				return {
					categories: rows.map((r) => ({
						id: r.id,
						name: r.name,
						books: Number(r.books ?? 0),
					})),
				}
			})
			.post('/api/v1/categories', async ({ request, body, set }) => {
				await writer(request)
				const name =
					typeof body === 'object' && body !== null && 'name' in body
						? String((body as { name: unknown }).name ?? '').trim()
						: ''
				if (name === '' || name.length > 100) {
					throw new ValidationError('Nama kategori wajib diisi (maks 100)')
				}
				try {
					const [result] = await pool.query<ResultSetHeader>(
						'INSERT INTO categories (name) VALUES (?)',
						[name],
					)
					set.status = 201
					return { category: { id: result.insertId, name, books: 0 } }
				} catch (error) {
					if (isDuplicate(error)) {
						throw new ConflictError(`Kategori sudah ada: ${name}`)
					}
					throw error
				}
			})
			.patch('/api/v1/categories/:id', async ({ request, params, body }) => {
				await writer(request)
				const id = idParam(params.id, 'kategori')
				const name =
					typeof body === 'object' && body !== null && 'name' in body
						? String((body as { name: unknown }).name ?? '').trim()
						: ''
				if (name === '' || name.length > 100) {
					throw new ValidationError('Nama kategori wajib diisi (maks 100)')
				}
				try {
					const [result] = await pool.query<ResultSetHeader>(
						'UPDATE categories SET name = ? WHERE id = ?',
						[name, id],
					)
					if (result.affectedRows === 0) {
						throw new NotFoundError('Kategori tidak ditemukan')
					}
				} catch (error) {
					if (isDuplicate(error)) {
						throw new ConflictError(`Kategori sudah ada: ${name}`)
					}
					throw error
				}
				return { category: { id, name } }
			})
			.delete('/api/v1/categories/:id', async ({ request, params }) => {
				await writer(request)
				const id = idParam(params.id, 'kategori')
				const [rows] = await pool.query<(RowDataPacket & { books: number })[]>(
					'SELECT COUNT(*) AS books FROM books WHERE category_id = ?',
					[id],
				)
				if (Number(rows[0]?.books ?? 0) > 0) {
					throw new ConflictError(
						'Kategori masih dipakai buku; pindahkan bukunya dulu',
					)
				}
				const [result] = await pool.query<ResultSetHeader>(
					'DELETE FROM categories WHERE id = ?',
					[id],
				)
				if (result.affectedRows === 0) {
					throw new NotFoundError('Kategori tidak ditemukan')
				}
				return { deleted: id }
			})
			// --- Buku ------------------------------------------------------------
			.get('/api/v1/books', async ({ request, query }) => {
				await principal(request)
				const search = parseBookSearch(query as Record<string, unknown>)
				const { whereSql, params } = bookSearchWhere(search)
				const page = intParam(query.page, 1, 100000)
				const pageSize = intParam(query.pageSize, 25, 100)
				const [countRows] = await pool.query<
					(RowDataPacket & { total: number })[]
				>(`SELECT COUNT(*) AS total FROM books b ${whereSql}`, params)
				const total = Number(countRows[0]?.total ?? 0)
				const [rows] = await pool.query<BookRow[]>(
					`${BOOK_SELECT} ${whereSql}
				 GROUP BY b.id ORDER BY b.title, b.id LIMIT ? OFFSET ?`,
					[...params, pageSize, (page - 1) * pageSize],
				)
				return {
					books: rows.map(mapBook),
					page,
					pageSize,
					total,
					totalPages: Math.max(1, Math.ceil(total / pageSize)),
				}
			})
			.post('/api/v1/books', async ({ request, body, set }) => {
				await writer(request)
				const input = validateBook(body)
				const bulk = parseBulkCopies(body)
				await assertBookRefs(pool, input)
				if (bulk === null) {
					const [result] = await pool.query<ResultSetHeader>(
						`INSERT INTO books (${BOOK_COLUMNS})
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						bookParams(input),
					)
					set.status = 201
					const row = await getBook(pool, result.insertId)
					return { book: row ? mapBook(row) : null }
				}
				// Buku + eksemplar massal satu transaksi: barcode
				// bentrok membatalkan semuanya, tidak ada buku
				// setengah jadi tanpa eksemplar.
				try {
					const created = await withTransaction(pool, async (conn) => {
						const [result] = await conn.query<ResultSetHeader>(
							`INSERT INTO books (${BOOK_COLUMNS})
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							bookParams(input),
						)
						const barcodes = await insertBulkCopies(conn, result.insertId, bulk)
						return { bookId: result.insertId, barcodes }
					})
					set.status = 201
					const row = await getBook(pool, created.bookId)
					return {
						book: row ? mapBook(row) : null,
						copiesCreated: created.barcodes.length,
						barcodes: created.barcodes,
					}
				} catch (error) {
					if (isDuplicate(error)) {
						throw new ConflictError(
							'Barcode bentrok dengan eksemplar yang sudah ada; buku tidak dibuat. Coba lagi atau ganti awalan barcode.',
						)
					}
					throw error
				}
			})
			.get('/api/v1/books/:id', async ({ request, params }) => {
				await principal(request)
				const id = idParam(params.id, 'buku')
				const row = await getBook(pool, id)
				if (row === undefined) throw new NotFoundError('Buku tidak ditemukan')
				const [copies] = await pool.query<CopyRow[]>(
					'SELECT * FROM copies WHERE book_id = ? ORDER BY barcode',
					[id],
				)
				return { book: mapBook(row), copies: copies.map(mapCopy) }
			})
			.patch('/api/v1/books/:id', async ({ request, params, body }) => {
				await writer(request)
				const id = idParam(params.id, 'buku')
				if ((await getBook(pool, id)) === undefined) {
					throw new NotFoundError('Buku tidak ditemukan')
				}
				const input = validateBook(body)
				await assertBookRefs(pool, input)
				await pool.query<ResultSetHeader>(
					`UPDATE books SET title = ?, author = ?, publisher = ?,
					year = ?, edition = ?, isbn = ?, category_id = ?,
					collection_type_id = ?, shelf_location = ?,
					description = ?, cover_url = ?
				 WHERE id = ?`,
					[...bookParams(input), id],
				)
				const row = await getBook(pool, id)
				return { book: row ? mapBook(row) : null }
			})
			.delete('/api/v1/books/:id', async ({ request, params }) => {
				await writer(request)
				const id = idParam(params.id, 'buku')
				if ((await getBook(pool, id)) === undefined) {
					throw new NotFoundError('Buku tidak ditemukan')
				}
				const [busy] = await pool.query<(RowDataPacket & { total: number })[]>(
					`SELECT COUNT(*) AS total FROM copies
				 WHERE book_id = ? AND status IN ('dipinjam', 'direservasi')`,
					[id],
				)
				if (Number(busy[0]?.total ?? 0) > 0) {
					throw new ConflictError(
						'Buku masih punya eksemplar dipinjam/direservasi',
					)
				}
				await pool.query<ResultSetHeader>(
					'DELETE FROM copies WHERE book_id = ?',
					[id],
				)
				await pool.query<ResultSetHeader>('DELETE FROM books WHERE id = ?', [
					id,
				])
				return { deleted: id }
			})
			// --- Eksemplar -------------------------------------------------------
			.post(
				'/api/v1/books/:id/copies',
				async ({ request, params, body, set }) => {
					await writer(request)
					const bookId = idParam(params.id, 'buku')
					if ((await getBook(pool, bookId)) === undefined) {
						throw new NotFoundError('Buku tidak ditemukan')
					}
					const input = validateCopy(body)
					try {
						const [result] = await pool.query<ResultSetHeader>(
							`INSERT INTO copies (book_id, barcode, \`condition\`, status, acquired_at, notes)
					 VALUES (?, ?, ?, 'tersedia', ?, ?)`,
							[
								bookId,
								input.barcode,
								input.condition,
								input.acquiredAt,
								input.notes,
							],
						)
						set.status = 201
						return {
							copy: {
								id: result.insertId,
								bookId,
								barcode: input.barcode,
								condition: input.condition,
								status: 'tersedia',
								acquiredAt: input.acquiredAt,
								notes: input.notes,
							},
						}
					} catch (error) {
						if (isDuplicate(error)) {
							throw new ConflictError(
								`Barcode sudah dipakai eksemplar lain: ${input.barcode}`,
							)
						}
						throw error
					}
				},
			)
			.post(
				'/api/v1/books/:id/copies/bulk',
				async ({ request, params, body, set }) => {
					await writer(request)
					const bookId = idParam(params.id, 'buku')
					const input = validateBulkCopies(body)
					try {
						const barcodes = await withTransaction(pool, async (conn) => {
							// Kunci baris buku: tambah massal bersamaan
							// untuk judul yang sama antre, nomor urut
							// tidak dihitung dari potret yang sama.
							const [rows] = await conn.query<
								(RowDataPacket & { id: number })[]
							>('SELECT id FROM books WHERE id = ? FOR UPDATE', [bookId])
							if (rows[0] === undefined) {
								throw new NotFoundError('Buku tidak ditemukan')
							}
							return insertBulkCopies(conn, bookId, input)
						})
						set.status = 201
						const row = await getBook(pool, bookId)
						return {
							book: row ? mapBook(row) : null,
							copiesCreated: barcodes.length,
							barcodes,
						}
					} catch (error) {
						if (isDuplicate(error)) {
							throw new ConflictError(
								'Barcode bentrok dengan eksemplar yang sudah ada; tidak ada eksemplar ditambah. Coba lagi atau ganti awalan barcode.',
							)
						}
						throw error
					}
				},
			)
			.patch('/api/v1/copies/:id', async ({ request, params, body }) => {
				await writer(request)
				const id = idParam(params.id, 'eksemplar')
				const [rows] = await pool.query<CopyRow[]>(
					'SELECT * FROM copies WHERE id = ?',
					[id],
				)
				const copy = rows[0]
				if (copy === undefined) {
					throw new NotFoundError('Eksemplar tidak ditemukan')
				}
				const input = validateCopy(body)
				const rawStatus =
					typeof body === 'object' && body !== null && 'status' in body
						? (body as { status: unknown }).status
						: undefined
				let status = copy.status
				if (rawStatus !== undefined && rawStatus !== copy.status) {
					if (copy.status === 'dipinjam') {
						throw new ConflictError(
							'Eksemplar sedang dipinjam; statusnya diubah lewat sirkulasi',
						)
					}
					if (rawStatus !== 'tersedia' && rawStatus !== 'direservasi') {
						throw new ValidationError(
							'Status dipinjam tidak bisa diset manual; gunakan sirkulasi',
						)
					}
					status = rawStatus
				}
				try {
					await pool.query<ResultSetHeader>(
						`UPDATE copies SET barcode = ?, \`condition\` = ?, status = ?,
						acquired_at = ?, notes = ?
					 WHERE id = ?`,
						[
							input.barcode,
							input.condition,
							status,
							input.acquiredAt,
							input.notes,
							id,
						],
					)
				} catch (error) {
					if (isDuplicate(error)) {
						throw new ConflictError(
							`Barcode sudah dipakai eksemplar lain: ${input.barcode}`,
						)
					}
					throw error
				}
				return {
					copy: { ...mapCopy(copy), ...input, status },
				}
			})
			.delete('/api/v1/copies/:id', async ({ request, params }) => {
				await writer(request)
				const id = idParam(params.id, 'eksemplar')
				const [rows] = await pool.query<CopyRow[]>(
					'SELECT * FROM copies WHERE id = ?',
					[id],
				)
				const copy = rows[0]
				if (copy === undefined) {
					throw new NotFoundError('Eksemplar tidak ditemukan')
				}
				if (copy.status === 'dipinjam' || copy.status === 'direservasi') {
					throw new ConflictError(
						`Eksemplar berstatus ${copy.status} tidak bisa dihapus`,
					)
				}
				await pool.query<ResultSetHeader>('DELETE FROM copies WHERE id = ?', [
					id,
				])
				return { deleted: id }
			})
			// --- Impor / ekspor / label ------------------------------------------
			.post('/api/v1/catalog/import', async ({ request, query, body }) => {
				await writer(request)
				const mode = typeof query.mode === 'string' ? query.mode : 'simulasi'
				if (mode !== 'simulasi' && mode !== 'terapkan') {
					throw new ValidationError('Mode impor harus simulasi atau terapkan')
				}
				let text: string
				const file =
					typeof body === 'object' && body !== null && 'file' in body
						? (body as { file: unknown }).file
						: undefined
				if (file instanceof File) {
					if (file.size > MAX_IMPORT_BYTES) {
						throw new ValidationError(
							`Berkas CSV maksimal ${MAX_IMPORT_BYTES / 1000} KB`,
						)
					}
					text = await file.text()
				} else if (typeof body === 'string') {
					if (body.length > MAX_IMPORT_BYTES) {
						throw new ValidationError(
							`Berkas CSV maksimal ${MAX_IMPORT_BYTES / 1000} KB`,
						)
					}
					text = body
				} else {
					throw new ValidationError(
						'Unggah berkas CSV sebagai field "file" (multipart/form-data)',
					)
				}

				const [bookRows] = await pool.query<
					(RowDataPacket & {
						id: number
						title: string
						author: string | null
						publisher: string | null
						year: number | null
						edition: string | null
						isbn: string | null
						category_id: number | null
						collection_type_id: number
						shelf_location: string | null
					})[]
				>(
					`SELECT id, title, author, publisher, year, edition, isbn,
					category_id, collection_type_id, shelf_location FROM books`,
				)
				const [barcodeRows] = await pool.query<
					(RowDataPacket & { barcode: string })[]
				>('SELECT barcode FROM copies')
				const [categoryRows] = await pool.query<
					(RowDataPacket & { id: number; name: string })[]
				>('SELECT id, name FROM categories')
				const [typeRows] = await pool.query<
					(RowDataPacket & { id: number; code: string; name: string })[]
				>('SELECT id, code, name FROM collection_types')

				const plan = planImport(text, {
					books: bookRows.map((b) => ({
						id: b.id,
						title: b.title,
						author: b.author,
						publisher: b.publisher,
						year: b.year === null ? null : Number(b.year),
						edition: b.edition,
						isbn: b.isbn,
						categoryId: b.category_id,
						collectionTypeId: b.collection_type_id,
						shelfLocation: b.shelf_location,
					})),
					barcodes: barcodeRows.map((b) => b.barcode),
					categories: categoryRows,
					collectionTypes: typeRows,
				})

				if (mode === 'terapkan') {
					const categoryIds = new Map<string, number>()
					for (const c of categoryRows) {
						categoryIds.set(c.name.toLowerCase(), c.id)
					}
					const bookIds = new Map<string, number>()
					for (const op of plan.operations) {
						if (op.kind === 'createCategory') {
							const [result] = await pool.query<ResultSetHeader>(
								'INSERT INTO categories (name) VALUES (?)',
								[op.name],
							)
							categoryIds.set(op.name.toLowerCase(), result.insertId)
						} else if (op.kind === 'createBook' || op.kind === 'updateBook') {
							const book: BookInput = {
								...op.book,
								categoryId:
									op.categoryName !== null
										? (categoryIds.get(op.categoryName.toLowerCase()) ?? null)
										: op.book.categoryId,
							}
							if (op.kind === 'createBook') {
								const [result] = await pool.query<ResultSetHeader>(
									`INSERT INTO books (${BOOK_COLUMNS})
								 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
									bookParams(book),
								)
								bookIds.set(op.key, result.insertId)
							} else {
								await pool.query<ResultSetHeader>(
									`UPDATE books SET title = ?, author = ?, publisher = ?,
									year = ?, edition = ?, isbn = ?, category_id = ?,
									collection_type_id = ?, shelf_location = ?
								 WHERE id = ?`,
									[
										book.title,
										book.author,
										book.publisher,
										book.year,
										book.edition,
										book.isbn,
										book.categoryId,
										book.collectionTypeId,
										book.shelfLocation,
										op.id,
									],
								)
							}
						} else {
							const bookId =
								op.bookId ??
								(op.bookKey !== null ? bookIds.get(op.bookKey) : undefined)
							if (bookId === undefined) {
								throw new Error(`Buku impor tidak ditemukan: ${op.barcode}`)
							}
							await pool.query<ResultSetHeader>(
								`INSERT INTO copies (book_id, barcode, \`condition\`, status)
							 VALUES (?, ?, 'baik', 'tersedia')`,
								[bookId, op.barcode],
							)
						}
					}
				}
				return {
					mode,
					counts: plan.counts,
					errors: plan.errors,
				}
			})
			.get('/api/v1/catalog/export.csv', async ({ request }) => {
				await writer(request)
				const [rows] = await pool.query<
					(RowDataPacket & {
						title: string
						author: string | null
						publisher: string | null
						year: number | null
						edition: string | null
						isbn: string | null
						category_name: string | null
						collection_type_code: string
						shelf_location: string | null
						barcode: string | null
					})[]
				>(
					`SELECT b.title, b.author, b.publisher, b.year, b.edition,
					b.isbn, c.name AS category_name, t.code AS collection_type_code,
					b.shelf_location, cp.barcode
				 FROM books b
				 JOIN collection_types t ON t.id = b.collection_type_id
				 LEFT JOIN categories c ON c.id = b.category_id
				 LEFT JOIN copies cp ON cp.book_id = b.id
				 ORDER BY b.title, cp.barcode`,
				)
				const header =
					'judul,penulis,penerbit,tahun,edisi,isbn,kategori,jenis_koleksi,lokasi_rak,barcode'
				const lines = rows.map((r) =>
					[
						r.title,
						r.author,
						r.publisher,
						r.year === null ? null : Number(r.year),
						r.edition,
						r.isbn,
						r.category_name,
						r.collection_type_code,
						r.shelf_location,
						r.barcode,
					]
						.map(csvEscape)
						.join(','),
				)
				return new Response([header, ...lines].join('\n'), {
					headers: {
						'content-type': 'text/csv; charset=utf-8',
						'content-disposition': 'attachment; filename="katalog.csv"',
					},
				})
			})
			.get('/api/v1/catalog/labels', async ({ request, query }) => {
				await writer(request)
				const idsText = typeof query.ids === 'string' ? query.ids : ''
				const ids = idsText
					.split(',')
					.map((v) => Number(v.trim()))
					.filter((v) => Number.isInteger(v) && v > 0)
					.slice(0, 500)
				if (ids.length === 0) {
					throw new ValidationError('Pilih eksemplar dulu (ids=1,2,3)')
				}
				const placeholders = ids.map(() => '?').join(', ')
				const [rows] = await pool.query<
					(RowDataPacket & {
						id: number
						barcode: string
						title: string
						shelf_location: string | null
						collection_type_name: string
					})[]
				>(
					`SELECT cp.id, cp.barcode, b.title, b.shelf_location,
					t.name AS collection_type_name
				 FROM copies cp
				 JOIN books b ON b.id = cp.book_id
				 JOIN collection_types t ON t.id = b.collection_type_id
				 WHERE cp.id IN (${placeholders})
				 ORDER BY cp.barcode`,
					ids,
				)
				return {
					labels: rows.map((r) => ({
						id: r.id,
						barcode: r.barcode,
						title: r.title,
						shelfLocation: r.shelf_location,
						collectionTypeName: r.collection_type_name,
					})),
				}
			})
	)
}
