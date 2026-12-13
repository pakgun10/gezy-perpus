import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import type { Role } from '../src/auth/gezylogin.js'
import type { SessionService } from '../src/auth/sessions.js'
import {
	bookSearchWhere,
	csvEscape,
	parseBookSearch,
	parseBulkCopies,
	parseCsv,
	planBulkBarcodes,
	planImport,
	validateBook,
	validateBulkCopies,
	validateCollectionType,
	validateCopy,
} from '../src/catalog/catalog.js'
import { loadGezyLoginConfig } from '../src/config.js'
import type { DbPool } from '../src/db/pool.js'
import { createApiApp } from '../src/http/api-routes.js'
import { SchoolNameService } from '../src/school/school-name.js'
import { createApp } from '../src/server.js'

describe('validasi jenis koleksi', () => {
	test('bawaan Umum dan Paket sah, denda Rp0 diterima', () => {
		const umum = validateCollectionType({
			name: 'Umum',
			loanDaysStudent: 7,
			loanDaysStaff: 14,
			quotaStudent: 2,
			quotaStaff: 5,
			finePerDay: 1000,
			maxRenewals: 1,
		})
		expect(umum.code).toBe('umum')
		expect(umum.loanUntilTermEnd).toBe(false)
		const paket = validateCollectionType({
			name: 'Paket',
			loanUntilTermEnd: true,
			loanDaysStudent: 7,
			quotaStudent: 15,
			quotaStaff: 15,
			finePerDay: 0,
			maxRenewals: 0,
		})
		// loan_until_term_end mengabaikan loan_days.
		expect(paket.loanDaysStudent).toBeNull()
		expect(paket.loanDaysStaff).toBeNull()
		expect(paket.finePerDay).toBe(0)
	})

	test('denda/kuota negatif dan lama pinjam 0 ditolak', () => {
		const base = {
			name: 'Umum',
			loanDaysStudent: 7,
			loanDaysStaff: 14,
			quotaStudent: 2,
			quotaStaff: 5,
			finePerDay: 1000,
			maxRenewals: 1,
		}
		expect(() => validateCollectionType({ ...base, finePerDay: -1 })).toThrow()
		expect(() =>
			validateCollectionType({ ...base, quotaStudent: -1 }),
		).toThrow()
		expect(() =>
			validateCollectionType({ ...base, loanDaysStudent: 0 }),
		).toThrow()
		// Kuota 0 sah (referensi: tidak boleh dipinjam pulang).
		expect(
			validateCollectionType({ ...base, quotaStudent: 0 }).quotaStudent,
		).toBe(0)
	})
})

describe('validasi buku dan eksemplar', () => {
	test('ISBN dinormalisasi dan divalidasi', () => {
		const book = validateBook({
			title: 'Matematika VIII',
			isbn: '978-602-1234-56-7',
			collectionTypeId: 2,
		})
		expect(book.isbn).toBe('9786021234567')
		expect(() =>
			validateBook({ title: 'X', isbn: '123', collectionTypeId: 1 }),
		).toThrow()
		expect(() => validateBook({ title: '', collectionTypeId: 1 })).toThrow()
	})

	test('barcode tanpa spasi, kondisi dikenal', () => {
		expect(validateCopy({ barcode: 'PKT-001' }).condition).toBe('baik')
		expect(() => validateCopy({ barcode: 'PKT 001' })).toThrow()
		expect(() =>
			validateCopy({ barcode: 'PKT-001', condition: 'sobek' }),
		).toThrow()
	})
})

describe('eksemplar massal', () => {
	test('count 1 dan 30 dengan awalan PAKET-MAT7', () => {
		expect(
			planBulkBarcodes({
				count: 1,
				barcodePrefix: 'PAKET-MAT7',
				bookId: 9,
				existingBarcodes: [],
			}),
		).toEqual(['PAKET-MAT7-001'])
		const thirty = planBulkBarcodes({
			count: 30,
			barcodePrefix: 'PAKET-MAT7',
			bookId: 9,
			existingBarcodes: [],
		})
		expect(thirty).toHaveLength(30)
		expect(thirty[0]).toBe('PAKET-MAT7-001')
		expect(thirty[29]).toBe('PAKET-MAT7-030')
	})

	test('nomor urut melanjutkan barcode berawalan sama yang ada', () => {
		const barcodes = planBulkBarcodes({
			count: 3,
			barcodePrefix: 'PAKET-MAT7',
			bookId: 9,
			existingBarcodes: [
				'PAKET-MAT7-001',
				'paket-mat7-030',
				'PAKET-MAT7-ABC',
				'PAKET-MAT8-099',
				'LAIN-500',
			],
		})
		expect(barcodes).toEqual([
			'PAKET-MAT7-031',
			'PAKET-MAT7-032',
			'PAKET-MAT7-033',
		])
	})

	test('awalan kosong pola BK<id buku>, lanjut dari yang ada', () => {
		expect(
			planBulkBarcodes({
				count: 2,
				barcodePrefix: null,
				bookId: 42,
				existingBarcodes: ['BK42-007', 'BK420-099'],
			}),
		).toEqual(['BK42-008', 'BK42-009'])
	})

	test('validasi jumlah 1–500 dan awalan aman', () => {
		expect(validateBulkCopies({ count: 30 })).toEqual({
			count: 30,
			barcodePrefix: null,
		})
		expect(
			validateBulkCopies({ count: '500', barcodePrefix: ' PAKET-MAT7 ' }),
		).toEqual({ count: 500, barcodePrefix: 'PAKET-MAT7' })
		expect(() => validateBulkCopies({ count: 0 })).toThrow()
		expect(() => validateBulkCopies({ count: 501 })).toThrow()
		expect(() => validateBulkCopies({ count: 2.5 })).toThrow()
		expect(() => validateBulkCopies({})).toThrow()
		expect(() =>
			validateBulkCopies({ count: 1, barcodePrefix: 'PAKET MAT7' }),
		).toThrow()
		expect(() =>
			validateBulkCopies({ count: 1, barcodePrefix: '-PAKET' }),
		).toThrow()
		expect(() =>
			validateBulkCopies({ count: 1, barcodePrefix: 'A'.repeat(21) }),
		).toThrow()
		// copies opsional di POST /books: absen = perilaku lama.
		expect(parseBulkCopies({ title: 'Buku' })).toBeNull()
		expect(parseBulkCopies({ copies: { count: 2 } })?.count).toBe(2)
		expect(() => parseBulkCopies({ copies: { count: 0 } })).toThrow()
	})
})

describe('pencarian katalog', () => {
	test('q + filter kategori/jenis/ketersediaan jadi klausa WHERE', () => {
		const search = parseBookSearch({
			q: 'matematika',
			categoryId: '3',
			collectionTypeId: '2',
			availability: 'tersedia',
		})
		const { whereSql, params } = bookSearchWhere(search)
		expect(whereSql).toContain('b.title LIKE ?')
		expect(whereSql).toContain('b.category_id = ?')
		expect(whereSql).toContain('EXISTS')
		expect(params).toEqual([
			'%matematika%',
			'%matematika%',
			'%matematika%',
			3,
			2,
		])
		expect(() => parseBookSearch({ availability: 'banyak' })).toThrow()
		const habis = bookSearchWhere(parseBookSearch({ availability: 'habis' }))
		expect(habis.whereSql).toContain('NOT EXISTS')
	})
})

describe('CSV', () => {
	test('koma dalam kutip, kutip ganda, CRLF, BOM, titik koma', () => {
		const rows = parseCsv(
			'\uFEFFjudul,penulis\r\n"Buku, Jilid 1","Penulis ""A"""\r\nLaskar,Andrea\n',
		)
		expect(rows).toEqual([
			['judul', 'penulis'],
			['Buku, Jilid 1', 'Penulis "A"'],
			['Laskar', 'Andrea'],
		])
		expect(parseCsv('judul;barcode\nBuku;B-1')).toEqual([
			['judul', 'barcode'],
			['Buku', 'B-1'],
		])
		expect(csvEscape('Buku, Jilid 1')).toBe('"Buku, Jilid 1"')
		expect(csvEscape(null)).toBe('')
	})
})

const SNAPSHOT = {
	books: [
		{
			id: 10,
			title: 'Matematika VIII',
			author: 'Tim',
			publisher: null,
			year: null,
			edition: null,
			isbn: '9786021234567',
			categoryId: null,
			collectionTypeId: 2,
			shelfLocation: null,
		},
	],
	barcodes: ['LAMA-1'],
	categories: [{ id: 5, name: 'Matematika' }],
	collectionTypes: [
		{ id: 1, code: 'umum', name: 'Umum' },
		{ id: 2, code: 'paket', name: 'Paket' },
	],
}

describe('rencana impor CSV', () => {
	test('dedup buku, kategori baru, barcode lama dilewati, baris gagal tercatat', () => {
		const csv = [
			'judul,penulis,penerbit,tahun,edisi,isbn,kategori,jenis_koleksi,lokasi_rak,barcode',
			// Buku lama (ISBN sama): metadata diperbarui, eksemplar baru.
			'Matematika VIII,Tim,Erlangga,2024,,978-602-1234-56-7,Matematika,paket,R1,PKT-1',
			// Buku sama lagi: dilewati, eksemplar kedua.
			'Matematika VIII,Tim,Erlangga,2024,,9786021234567,Matematika,Paket,R1,PKT-2',
			// Buku baru tanpa ISBN + kategori baru.
			'Laskar Pelangi,Andrea Hirata,Bentang,2005,,,Fiksi,umum,R2,UM-1',
			// Judul+penulis sama: tidak diduplikasi.
			'Laskar Pelangi,Andrea Hirata,Bentang,2005,,,Fiksi,umum,R2,UM-2',
			// Barcode sudah ada di DB: eksemplar dilewati.
			'Laskar Pelangi,Andrea Hirata,Bentang,2005,,,Fiksi,umum,R2,LAMA-1',
			// Gagal: jenis tidak dikenal.
			'Buku Aneh,X,,,,,,gaib,,XX-1',
			// Gagal: barcode ganda di berkas.
			'Buku Lain,Y,,,,,,umum,,UM-1',
			// Gagal: judul kosong.
			',Y,,,,,,umum,,XX-2',
		].join('\n')
		const plan = planImport(csv, SNAPSHOT)
		expect(plan.counts.buku).toEqual({
			dibuat: 1,
			diperbarui: 1,
			dilewati: 3,
			gagal: 0,
		})
		expect(plan.counts.eksemplar).toEqual({
			dibuat: 4,
			diperbarui: 0,
			dilewati: 1,
			gagal: 3,
		})
		expect(plan.counts.kategori.dibuat).toBe(1)
		expect(plan.errors.map((e) => e.baris)).toEqual([7, 8, 9])
		expect(plan.errors[0]?.pesan).toContain('Jenis koleksi tidak dikenal')
		const kinds = plan.operations.map((o) => o.kind)
		expect(kinds).toContain('createCategory')
		expect(kinds).toContain('createBook')
		expect(kinds).toContain('updateBook')
		expect(kinds.filter((k) => k === 'createCopy')).toHaveLength(4)
	})

	test('header tanpa judul/barcode ditolak, jenis kosong = umum', () => {
		expect(() => planImport('judul,penulis\nX,Y', SNAPSHOT)).toThrow()
		const plan = planImport('judul,barcode\nBuku Bebas,BB-1', SNAPSHOT)
		expect(plan.counts.buku.dibuat).toBe(1)
		expect(plan.counts.eksemplar.dibuat).toBe(1)
	})
})

// --- Otorisasi rute katalog ---------------------------------------------------

const SESSION_KEY = randomBytes(32).toString('base64')
const ROLES: Record<number, Role> = {
	1: 'admin',
	2: 'petugas',
	3: 'guru',
	4: 'murid',
}

function makeApp() {
	const writes: string[] = []
	const pool = {
		query: async (sql: string, params: unknown[] = []) => {
			if (sql.includes('FROM users WHERE id = ?')) {
				const id = Number(params[0])
				return [
					[
						{
							id,
							role: ROLES[id],
							full_name: `Pengguna ${id}`,
							username: `user${id}`,
							central_user_id: id,
							idp_subject: String(id),
							status: 'active',
						},
					],
				]
			}
			if (sql.includes('COUNT(*) AS total FROM books')) return [[{ total: 0 }]]
			if (sql.includes('FROM collection_types')) {
				return [
					[
						{ id: 1, code: 'umum', name: 'Umum' },
						{ id: 2, code: 'paket', name: 'Paket' },
					],
				]
			}
			if (sql.startsWith('SELECT')) return [[]]
			writes.push(sql)
			return [{ affectedRows: 1, insertId: 99 }]
		},
		getConnection: async () => ({
			beginTransaction: async () => {},
			commit: async () => {},
			rollback: async () => {},
			release: () => {},
			query: async (sql: string) => {
				if (sql.includes('FOR UPDATE')) return [[{ id: 7 }]]
				if (sql.includes('barcode LIKE')) return [[]]
				writes.push(sql)
				return [{ affectedRows: 1, insertId: 99 }]
			},
		}),
	} as unknown as DbPool
	const sessions = {
		resolveSession: async (request: Request) => {
			const match = (request.headers.get('cookie') ?? '').match(
				/gezyperpus_session=(\d+)/,
			)
			return match ? { userId: Number(match[1]) } : null
		},
	} as unknown as SessionService
	const config = loadGezyLoginConfig({ SESSION_KEY })
	const schoolName = new SchoolNameService(pool, config, async () => {
		throw new Error('pusat mati')
	})
	const apiApp = createApiApp(pool, { sessions, config, schoolName })
	return { app: createApp(pool, undefined, { apiApp }), writes }
}

function req(path: string, userId?: number, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers)
	if (userId !== undefined)
		headers.set('cookie', `gezyperpus_session=${userId}`)
	return new Request(`http://localhost${path}`, { ...init, headers })
}

function json(body: unknown): RequestInit {
	return {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	}
}

describe('otorisasi katalog', () => {
	test('tanpa sesi 401; murid/guru boleh baca, tidak boleh tulis', async () => {
		const { app } = makeApp()
		expect((await app.handle(req('/api/v1/books'))).status).toBe(401)
		expect((await app.handle(req('/api/v1/books', 4))).status).toBe(200)
		expect((await app.handle(req('/api/v1/collection-types', 4))).status).toBe(
			200,
		)
		const book = { title: 'Buku', collectionTypeId: 1 }
		expect((await app.handle(req('/api/v1/books', 4, json(book)))).status).toBe(
			403,
		)
		expect((await app.handle(req('/api/v1/books', 3, json(book)))).status).toBe(
			403,
		)
		expect(
			(await app.handle(req('/api/v1/categories', 4, json({ name: 'Fiksi' }))))
				.status,
		).toBe(403)
		expect(
			(await app.handle(req('/api/v1/catalog/export.csv', 4))).status,
		).toBe(403)
	})

	test('petugas boleh tulis; validasi jenis koleksi jalan di rute', async () => {
		const { app, writes } = makeApp()
		const created = await app.handle(
			req(
				'/api/v1/collection-types',
				2,
				json({
					name: 'Referensi',
					loanDaysStudent: 1,
					loanDaysStaff: 1,
					quotaStudent: 0,
					quotaStaff: 0,
					finePerDay: 0,
					maxRenewals: 0,
				}),
			),
		)
		expect(created.status).toBe(201)
		expect(writes.some((q) => q.includes('INSERT INTO collection_types'))).toBe(
			true,
		)
		const invalid = await app.handle(
			req(
				'/api/v1/collection-types',
				2,
				json({
					name: 'Rusak',
					loanDaysStudent: 7,
					loanDaysStaff: 14,
					quotaStudent: 2,
					quotaStaff: 5,
					finePerDay: -500,
					maxRenewals: 1,
				}),
			),
		)
		expect(invalid.status).toBe(400)
	})

	test('eksemplar massal: murid/guru 403, petugas 201', async () => {
		const { app, writes } = makeApp()
		const bulk = { count: 3, barcodePrefix: 'PAKET-MAT7' }
		expect(
			(await app.handle(req('/api/v1/books/7/copies/bulk', 4, json(bulk))))
				.status,
		).toBe(403)
		expect(
			(await app.handle(req('/api/v1/books/7/copies/bulk', 3, json(bulk))))
				.status,
		).toBe(403)
		const added = await app.handle(
			req('/api/v1/books/7/copies/bulk', 2, json(bulk)),
		)
		expect(added.status).toBe(201)
		const addedBody = (await added.json()) as {
			copiesCreated: number
			barcodes: string[]
		}
		expect(addedBody.copiesCreated).toBe(3)
		expect(addedBody.barcodes).toEqual([
			'PAKET-MAT7-001',
			'PAKET-MAT7-002',
			'PAKET-MAT7-003',
		])
		// Jumlah tidak sah ditolak sebelum menulis.
		expect(
			(
				await app.handle(
					req('/api/v1/books/7/copies/bulk', 2, json({ count: 501 })),
				)
			).status,
		).toBe(400)
		// Tambah buku sekalian eksemplar: awalan kosong pola BK<id>.
		const created = await app.handle(
			req(
				'/api/v1/books',
				2,
				json({
					title: 'Matematika VII',
					collectionTypeId: 2,
					copies: { count: 2 },
				}),
			),
		)
		expect(created.status).toBe(201)
		const createdBody = (await created.json()) as { barcodes: string[] }
		expect(createdBody.barcodes).toEqual(['BK99-001', 'BK99-002'])
		expect(writes.filter((q) => q.includes('INSERT INTO copies'))).toHaveLength(
			2,
		)
	})

	test('impor CSV simulasi lewat unggahan berkas tidak menulis', async () => {
		const { app, writes } = makeApp()
		const form = new FormData()
		form.set(
			'file',
			new File(['judul,barcode\nBuku Uji,BU-1\n,BU-2'], 'katalog.csv', {
				type: 'text/csv',
			}),
		)
		const res = await app.handle(
			req('/api/v1/catalog/import?mode=simulasi', 2, {
				method: 'POST',
				body: form,
			}),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			mode: string
			counts: { eksemplar: { dibuat: number; gagal: number } }
			errors: { baris: number }[]
		}
		expect(body.mode).toBe('simulasi')
		expect(body.counts.eksemplar.dibuat).toBe(1)
		expect(body.counts.eksemplar.gagal).toBe(1)
		expect(body.errors[0]?.baris).toBe(3)
		expect(writes).toEqual([])
		// Murid tidak boleh impor.
		const form2 = new FormData()
		form2.set('file', new File(['judul,barcode\nX,X-1'], 'k.csv'))
		const denied = await app.handle(
			req('/api/v1/catalog/import?mode=terapkan', 4, {
				method: 'POST',
				body: form2,
			}),
		)
		expect(denied.status).toBe(403)
	})
})
