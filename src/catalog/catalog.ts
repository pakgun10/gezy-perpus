/**
 * Logika murni katalog (0.3.0): validasi jenis koleksi/buku/
 * eksemplar, pembangun klausa pencarian, parsing CSV, dan
 * perencanaan impor. Tanpa DB/jaringan supaya bisa dites unit;
 * rute HTTP di src/http/catalog-routes.ts yang mengeksekusinya.
 *
 * Aturan pinjam per jenis koleksi (keputusan owner 2026-12-13):
 * lama pinjam murid/staf atau jatuh tempo akhir semester aktif,
 * kuota per peran dihitung per jenis, denda/hari boleh Rp0,
 * batas perpanjangan. Denda pinjaman adalah snapshot denda jenis
 * saat dipinjam — kolomnya disiapkan di 0.4.0 (sirkulasi).
 */

import { ValidationError } from '../http/errors.js'

export interface CollectionTypeInput {
	code: string
	name: string
	loanDaysStudent: number | null
	loanDaysStaff: number | null
	loanUntilTermEnd: boolean
	quotaStudent: number
	quotaStaff: number
	finePerDay: number
	maxRenewals: number
	isActive: boolean
}

export interface BookInput {
	title: string
	author: string | null
	publisher: string | null
	year: number | null
	edition: string | null
	isbn: string | null
	categoryId: number | null
	collectionTypeId: number
	shelfLocation: string | null
	description: string | null
	coverUrl: string | null
}

export type CopyCondition = 'baik' | 'rusak' | 'hilang'
export type CopyStatus = 'tersedia' | 'dipinjam' | 'direservasi'

export interface CopyInput {
	barcode: string
	condition: CopyCondition
	acquiredAt: string | null
	notes: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function reqString(
	body: Record<string, unknown>,
	field: string,
	label: string,
	max: number,
): string {
	const value = body[field]
	if (typeof value !== 'string' || value.trim() === '') {
		throw new ValidationError(`${label} wajib diisi`)
	}
	const trimmed = value.trim()
	if (trimmed.length > max) {
		throw new ValidationError(`${label} maksimal ${max} karakter`)
	}
	return trimmed
}

function optString(
	body: Record<string, unknown>,
	field: string,
	label: string,
	max: number,
): string | null {
	const value = body[field]
	if (value === undefined || value === null || value === '') return null
	if (typeof value !== 'string') {
		throw new ValidationError(`${label} harus teks`)
	}
	const trimmed = value.trim()
	if (trimmed === '') return null
	if (trimmed.length > max) {
		throw new ValidationError(`${label} maksimal ${max} karakter`)
	}
	return trimmed
}

function reqInt(
	body: Record<string, unknown>,
	field: string,
	label: string,
	min: number,
	max: number,
): number {
	const value = body[field]
	const n = typeof value === 'string' ? Number(value) : value
	if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
		throw new ValidationError(`${label} harus bilangan bulat ${min}–${max}`)
	}
	return n
}

function optInt(
	body: Record<string, unknown>,
	field: string,
	label: string,
	min: number,
	max: number,
): number | null {
	const value = body[field]
	if (value === undefined || value === null || value === '') return null
	return reqInt(body, field, label, min, max)
}

function optBool(
	body: Record<string, unknown>,
	field: string,
	fallback: boolean,
): boolean {
	const value = body[field]
	if (value === undefined || value === null) return fallback
	if (typeof value === 'boolean') return value
	if (value === 1 || value === '1' || value === 'true') return true
	if (value === 0 || value === '0' || value === 'false') return false
	throw new ValidationError(`Kolom ${field} harus boolean`)
}

export function slugifyCode(name: string): string {
	return name
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
}

/**
 * Validasi jenis koleksi. Denda dan kuota boleh 0 (denda Rp0 =
 * tanpa denda; kuota 0 = tidak boleh dipinjam pulang, mis.
 * referensi). loanUntilTermEnd mengabaikan loan_days: disimpan
 * NULL supaya tidak ada dua sumber kebenaran jatuh tempo.
 */
export function validateCollectionType(body: unknown): CollectionTypeInput {
	if (!isRecord(body)) throw new ValidationError('Isi jenis koleksi tidak sah')
	const name = reqString(body, 'name', 'Nama jenis koleksi', 100)
	const rawCode = optString(body, 'code', 'Kode jenis koleksi', 50)
	const code = (rawCode ?? slugifyCode(name)).toLowerCase()
	if (!/^[a-z0-9][a-z0-9-]*$/.test(code)) {
		throw new ValidationError(
			'Kode jenis koleksi hanya huruf kecil, angka, dan tanda hubung',
		)
	}
	const loanUntilTermEnd = optBool(body, 'loanUntilTermEnd', false)
	let loanDaysStudent: number | null = null
	let loanDaysStaff: number | null = null
	if (!loanUntilTermEnd) {
		loanDaysStudent = reqInt(
			body,
			'loanDaysStudent',
			'Lama pinjam murid (hari)',
			1,
			365,
		)
		loanDaysStaff = reqInt(
			body,
			'loanDaysStaff',
			'Lama pinjam guru/petugas (hari)',
			1,
			365,
		)
	}
	return {
		code,
		name,
		loanDaysStudent,
		loanDaysStaff,
		loanUntilTermEnd,
		quotaStudent: reqInt(body, 'quotaStudent', 'Kuota murid', 0, 100),
		quotaStaff: reqInt(body, 'quotaStaff', 'Kuota guru/petugas', 0, 100),
		finePerDay: reqInt(body, 'finePerDay', 'Denda per hari', 0, 1_000_000),
		maxRenewals: reqInt(body, 'maxRenewals', 'Batas perpanjangan', 0, 10),
		isActive: optBool(body, 'isActive', true),
	}
}

export function normalizeIsbn(value: string | null): string | null {
	if (value === null) return null
	const cleaned = value.replace(/[\s-]/g, '').toUpperCase()
	return cleaned === '' ? null : cleaned
}

export function validateBook(body: unknown): BookInput {
	if (!isRecord(body)) throw new ValidationError('Isi buku tidak sah')
	const isbn = normalizeIsbn(optString(body, 'isbn', 'ISBN', 20))
	if (isbn !== null && !/^(\d{9}[\dX]|\d{13})$/.test(isbn)) {
		throw new ValidationError('ISBN harus 10 atau 13 digit')
	}
	const coverUrl = optString(body, 'coverUrl', 'URL cover', 500)
	if (coverUrl !== null && !/^https?:\/\//.test(coverUrl)) {
		throw new ValidationError('URL cover harus diawali http:// atau https://')
	}
	return {
		title: reqString(body, 'title', 'Judul', 255),
		author: optString(body, 'author', 'Penulis', 191),
		publisher: optString(body, 'publisher', 'Penerbit', 191),
		year: optInt(body, 'year', 'Tahun terbit', 1000, 2100),
		edition: optString(body, 'edition', 'Edisi', 50),
		isbn,
		categoryId: optInt(
			body,
			'categoryId',
			'Kategori',
			1,
			Number.MAX_SAFE_INTEGER,
		),
		collectionTypeId: reqInt(
			body,
			'collectionTypeId',
			'Jenis koleksi',
			1,
			Number.MAX_SAFE_INTEGER,
		),
		shelfLocation: optString(body, 'shelfLocation', 'Lokasi rak', 100),
		description: optString(body, 'description', 'Deskripsi', 5000),
		coverUrl,
	}
}

const CONDITIONS: readonly CopyCondition[] = ['baik', 'rusak', 'hilang']

export function validateCopy(body: unknown): CopyInput {
	if (!isRecord(body)) throw new ValidationError('Isi eksemplar tidak sah')
	const barcode = reqString(body, 'barcode', 'Barcode', 64)
	if (/\s/.test(barcode)) {
		throw new ValidationError('Barcode tidak boleh mengandung spasi')
	}
	const rawCondition = body.condition ?? 'baik'
	if (
		typeof rawCondition !== 'string' ||
		!CONDITIONS.includes(rawCondition as CopyCondition)
	) {
		throw new ValidationError('Kondisi harus baik, rusak, atau hilang')
	}
	const acquiredAt = optString(body, 'acquiredAt', 'Tanggal perolehan', 10)
	if (acquiredAt !== null && !/^\d{4}-\d{2}-\d{2}$/.test(acquiredAt)) {
		throw new ValidationError('Tanggal perolehan harus YYYY-MM-DD')
	}
	return {
		barcode,
		condition: rawCondition as CopyCondition,
		acquiredAt,
		notes: optString(body, 'notes', 'Catatan', 255),
	}
}

// --- Eksemplar massal (0.5.1) ------------------------------------------------

export interface BulkCopiesInput {
	count: number
	barcodePrefix: string | null
}

export const MAX_BULK_COPIES = 500

/**
 * Validasi tambah eksemplar massal: jumlah 1–500, awalan barcode
 * opsional hanya huruf/angka/strip (maks 20, tidak diawali/
 * diakhiri strip). Awalan kosong = pola otomatis BK<id buku>.
 */
export function validateBulkCopies(body: unknown): BulkCopiesInput {
	if (!isRecord(body)) {
		throw new ValidationError('Isi eksemplar massal tidak sah')
	}
	const count = reqInt(body, 'count', 'Jumlah eksemplar', 1, MAX_BULK_COPIES)
	const barcodePrefix = optString(body, 'barcodePrefix', 'Awalan barcode', 20)
	if (
		barcodePrefix !== null &&
		!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(barcodePrefix)
	) {
		throw new ValidationError(
			'Awalan barcode hanya huruf, angka, dan tanda hubung',
		)
	}
	return { count, barcodePrefix }
}

/** Ambil `copies` opsional dari isi POST /books; null bila absen. */
export function parseBulkCopies(body: unknown): BulkCopiesInput | null {
	if (!isRecord(body) || body.copies === undefined || body.copies === null) {
		return null
	}
	return validateBulkCopies(body.copies)
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Rencanakan daftar barcode massal <awalan>-001, -002, … Nomor
 * urut melanjutkan nomor terbesar dari barcode berawalan sama yang
 * sudah ada (tidak peka huruf, mengikuti kolasi MariaDB), supaya
 * menambah stok judul yang sama tidak bentrok. Awalan kosong
 * memakai BK<id buku>. Fungsi murni; bentrok balapan antarpetugas
 * tetap ditangkap unik barcode di DB dan membatalkan transaksi.
 */
export function planBulkBarcodes(input: {
	count: number
	barcodePrefix: string | null
	bookId: number
	existingBarcodes: readonly string[]
}): string[] {
	const prefix = input.barcodePrefix ?? `BK${input.bookId}`
	const pattern = new RegExp(`^${escapeRegExp(prefix)}-(\\d+)$`, 'i')
	let next = 1
	for (const barcode of input.existingBarcodes) {
		const match = pattern.exec(barcode)
		if (match) next = Math.max(next, Number(match[1]) + 1)
	}
	return Array.from({ length: input.count }, (_, i) => {
		const seq = String(next + i).padStart(3, '0')
		return `${prefix}-${seq}`
	})
}

export interface BookSearch {
	q: string
	categoryId: number | null
	collectionTypeId: number | null
	availability: '' | 'tersedia' | 'habis'
}

export function parseBookSearch(query: Record<string, unknown>): BookSearch {
	const q = typeof query.q === 'string' ? query.q.trim() : ''
	const categoryId = Number(query.categoryId)
	const collectionTypeId = Number(query.collectionTypeId)
	const availability =
		typeof query.availability === 'string' ? query.availability : ''
	if (!['', 'tersedia', 'habis'].includes(availability)) {
		throw new ValidationError('Ketersediaan harus tersedia atau habis')
	}
	return {
		q,
		categoryId:
			Number.isInteger(categoryId) && categoryId > 0 ? categoryId : null,
		collectionTypeId:
			Number.isInteger(collectionTypeId) && collectionTypeId > 0
				? collectionTypeId
				: null,
		availability: availability as BookSearch['availability'],
	}
}

function likePattern(search: string): string {
	return `%${search.replace(/[%_\\]/g, '\\$&')}%`
}

/** Klausa WHERE pencarian katalog; alias buku `b`. */
export function bookSearchWhere(search: BookSearch): {
	whereSql: string
	params: unknown[]
} {
	const where: string[] = []
	const params: unknown[] = []
	if (search.q !== '') {
		where.push('(b.title LIKE ? OR b.author LIKE ? OR b.isbn LIKE ?)')
		const pattern = likePattern(search.q)
		params.push(pattern, pattern, pattern)
	}
	if (search.categoryId !== null) {
		where.push('b.category_id = ?')
		params.push(search.categoryId)
	}
	if (search.collectionTypeId !== null) {
		where.push('b.collection_type_id = ?')
		params.push(search.collectionTypeId)
	}
	const availableExists = `EXISTS (SELECT 1 FROM copies cp
		WHERE cp.book_id = b.id AND cp.status = 'tersedia' AND cp.\`condition\` = 'baik')`
	if (search.availability === 'tersedia') where.push(availableExists)
	if (search.availability === 'habis') where.push(`NOT ${availableExists}`)
	return {
		whereSql: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
		params,
	}
}

// --- CSV --------------------------------------------------------------------

/**
 * Parser CSV kecil: koma dalam tanda kutip, kutip ganda "" di
 * dalam kutip, CRLF, BOM. Pemisah titik koma (Excel id-ID)
 * dideteksi dari baris header.
 */
export function parseCsv(text: string): string[][] {
	const source = text.replace(/^\uFEFF/, '')
	const firstLine = source.split(/\r?\n/, 1)[0] ?? ''
	const delimiter =
		firstLine.includes(';') && !firstLine.includes(',') ? ';' : ','
	const rows: string[][] = []
	let row: string[] = []
	let field = ''
	let inQuotes = false
	for (let i = 0; i < source.length; i++) {
		const ch = source[i] as string
		if (inQuotes) {
			if (ch === '"') {
				if (source[i + 1] === '"') {
					field += '"'
					i++
				} else {
					inQuotes = false
				}
			} else {
				field += ch
			}
			continue
		}
		if (ch === '"' && field === '') {
			inQuotes = true
		} else if (ch === delimiter) {
			row.push(field)
			field = ''
		} else if (ch === '\n' || ch === '\r') {
			if (ch === '\r' && source[i + 1] === '\n') i++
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

export function csvEscape(value: string | number | null): string {
	if (value === null) return ''
	const text = String(value)
	return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export const IMPORT_COLUMNS = [
	'judul',
	'penulis',
	'penerbit',
	'tahun',
	'edisi',
	'isbn',
	'kategori',
	'jenis_koleksi',
	'lokasi_rak',
	'barcode',
] as const

export interface ImportSnapshot {
	books: {
		id: number
		title: string
		author: string | null
		publisher: string | null
		year: number | null
		edition: string | null
		isbn: string | null
		categoryId: number | null
		collectionTypeId: number
		shelfLocation: string | null
	}[]
	barcodes: string[]
	categories: { id: number; name: string }[]
	collectionTypes: { id: number; code: string; name: string }[]
}

export interface ImportCounts {
	dibuat: number
	diperbarui: number
	dilewati: number
	gagal: number
}

export type ImportOperation =
	| { kind: 'createCategory'; name: string }
	| {
			kind: 'createBook'
			key: string
			book: BookInput
			categoryName: string | null
	  }
	| {
			kind: 'updateBook'
			id: number
			book: BookInput
			categoryName: string | null
	  }
	| {
			kind: 'createCopy'
			barcode: string
			bookId: number | null
			bookKey: string | null
	  }

export interface ImportPlan {
	counts: Record<'buku' | 'eksemplar' | 'kategori', ImportCounts>
	errors: { baris: number; pesan: string }[]
	operations: ImportOperation[]
}

function emptyCounts(): ImportCounts {
	return { dibuat: 0, diperbarui: 0, dilewati: 0, gagal: 0 }
}

function bookKey(
	isbn: string | null,
	title: string,
	author: string | null,
): string {
	return isbn !== null
		? `isbn:${isbn}`
		: `judul:${title.toLowerCase()}|${(author ?? '').toLowerCase()}`
}

/**
 * Rencanakan impor CSV: satu baris = satu eksemplar. Buku sama
 * (ISBN sama, atau judul+penulis sama bila ISBN kosong) tidak
 * diduplikasi; metadata buku lama diperbarui bila baris membawa
 * nilai berbeda; kategori baru dibuat; jenis koleksi harus sudah
 * ada (kode atau nama, tidak peka huruf); barcode yang sudah ada
 * dilewati, barcode ganda di dalam berkas gagal. Fungsi murni:
 * Simulasi dan Terapkan memakai rencana yang sama.
 */
export function planImport(text: string, snapshot: ImportSnapshot): ImportPlan {
	const rows = parseCsv(text)
	const counts: ImportPlan['counts'] = {
		buku: emptyCounts(),
		eksemplar: emptyCounts(),
		kategori: emptyCounts(),
	}
	const errors: ImportPlan['errors'] = []
	const operations: ImportOperation[] = []
	if (rows.length === 0) {
		throw new ValidationError('Berkas CSV kosong')
	}
	const header = (rows[0] as string[]).map((h) => h.trim().toLowerCase())
	const column = new Map<string, number>()
	header.forEach((h, i) => {
		if ((IMPORT_COLUMNS as readonly string[]).includes(h)) column.set(h, i)
	})
	for (const required of ['judul', 'barcode'] as const) {
		if (!column.has(required)) {
			throw new ValidationError(
				`Kolom ${required} wajib ada. Kolom yang dikenal: ${IMPORT_COLUMNS.join(', ')}`,
			)
		}
	}
	const cell = (row: string[], name: string): string => {
		const index = column.get(name)
		return index === undefined ? '' : (row[index] ?? '').trim()
	}

	const typeByKey = new Map<
		string,
		{ id: number; code: string; name: string }
	>()
	for (const t of snapshot.collectionTypes) {
		typeByKey.set(t.code.toLowerCase(), t)
		typeByKey.set(t.name.toLowerCase(), t)
	}
	const categoryByName = new Map<string, number | null>()
	for (const c of snapshot.categories) {
		categoryByName.set(c.name.toLowerCase(), c.id)
	}
	const existingBarcodes = new Set(snapshot.barcodes)
	const seenBarcodes = new Set<string>()
	const existingByKey = new Map<string, ImportSnapshot['books'][number]>()
	for (const b of snapshot.books) {
		existingByKey.set(bookKey(normalizeIsbn(b.isbn), b.title, b.author), b)
	}
	const plannedBooks = new Map<string, BookInput>()
	const updatedBookIds = new Set<number>()

	for (let i = 1; i < rows.length; i++) {
		const baris = i + 1
		const row = rows[i] as string[]
		const fail = (pesan: string) => {
			counts.eksemplar.gagal++
			errors.push({ baris, pesan })
		}
		const title = cell(row, 'judul')
		const barcode = cell(row, 'barcode')
		if (title === '') {
			fail('Judul kosong')
			continue
		}
		if (barcode === '' || /\s/.test(barcode)) {
			fail('Barcode kosong atau mengandung spasi')
			continue
		}
		if (seenBarcodes.has(barcode)) {
			fail(`Barcode ${barcode} ganda di dalam berkas`)
			continue
		}
		seenBarcodes.add(barcode)
		const yearText = cell(row, 'tahun')
		let year: number | null = null
		if (yearText !== '') {
			year = Number(yearText)
			if (!Number.isInteger(year) || year < 1000 || year > 2100) {
				fail(`Tahun tidak sah: ${yearText}`)
				continue
			}
		}
		const isbn = normalizeIsbn(cell(row, 'isbn') || null)
		if (isbn !== null && !/^(\d{9}[\dX]|\d{13})$/.test(isbn)) {
			fail(`ISBN tidak sah: ${cell(row, 'isbn')}`)
			continue
		}
		const typeText = cell(row, 'jenis_koleksi') || 'umum'
		const type = typeByKey.get(typeText.toLowerCase())
		if (type === undefined) {
			fail(`Jenis koleksi tidak dikenal: ${typeText} (buat dulu di Pengaturan)`)
			continue
		}
		const categoryName = cell(row, 'kategori') || null
		let categoryId: number | null = null
		if (categoryName !== null) {
			const known = categoryByName.get(categoryName.toLowerCase())
			if (known === undefined) {
				categoryByName.set(categoryName.toLowerCase(), null)
				operations.push({ kind: 'createCategory', name: categoryName })
				counts.kategori.dibuat++
			} else {
				categoryId = known
			}
		}
		const author = cell(row, 'penulis') || null
		const book: BookInput = {
			title,
			author,
			publisher: cell(row, 'penerbit') || null,
			year,
			edition: cell(row, 'edisi') || null,
			isbn,
			categoryId,
			collectionTypeId: type.id,
			shelfLocation: cell(row, 'lokasi_rak') || null,
			description: null,
			coverUrl: null,
		}
		const key = bookKey(isbn, title, author)
		const existing = existingByKey.get(key)
		let bookId: number | null = null
		let plannedKey: string | null = null
		if (existing !== undefined) {
			bookId = existing.id
			const merged: BookInput = {
				...book,
				author: book.author ?? existing.author,
				publisher: book.publisher ?? existing.publisher,
				year: book.year ?? existing.year,
				edition: book.edition ?? existing.edition,
				isbn: book.isbn ?? normalizeIsbn(existing.isbn),
				categoryId: categoryName !== null ? categoryId : existing.categoryId,
				shelfLocation: book.shelfLocation ?? existing.shelfLocation,
			}
			const changed =
				merged.title !== existing.title ||
				merged.author !== existing.author ||
				merged.publisher !== existing.publisher ||
				merged.year !== existing.year ||
				merged.edition !== existing.edition ||
				merged.isbn !== normalizeIsbn(existing.isbn) ||
				(categoryName !== null &&
					categoryId !== null &&
					categoryId !== existing.categoryId) ||
				merged.collectionTypeId !== existing.collectionTypeId ||
				merged.shelfLocation !== existing.shelfLocation
			if (changed && !updatedBookIds.has(existing.id)) {
				updatedBookIds.add(existing.id)
				operations.push({
					kind: 'updateBook',
					id: existing.id,
					book: merged,
					categoryName,
				})
				counts.buku.diperbarui++
			} else {
				counts.buku.dilewati++
			}
		} else if (plannedBooks.has(key)) {
			plannedKey = key
			counts.buku.dilewati++
		} else {
			plannedBooks.set(key, book)
			plannedKey = key
			operations.push({ kind: 'createBook', key, book, categoryName })
			counts.buku.dibuat++
		}
		if (existingBarcodes.has(barcode)) {
			counts.eksemplar.dilewati++
			continue
		}
		operations.push({
			kind: 'createCopy',
			barcode,
			bookId,
			bookKey: plannedKey,
		})
		counts.eksemplar.dibuat++
	}
	return { counts, errors, operations }
}
