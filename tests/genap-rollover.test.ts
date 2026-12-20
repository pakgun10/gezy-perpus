import { afterAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import {
	borrowCopy,
	getLoan,
	LOAN_SELECT,
	memberSummary,
} from '../src/circulation/service.js'
import { loadGezyLoginConfig } from '../src/config.js'
import { runMigrations } from '../src/db/migrate.js'
import { createPool, type DbPool } from '../src/db/pool.js'
import { runSync } from '../src/directory/sync.js'
import {
	calendarTermForDate,
	ensureCurrentTermId,
} from '../src/local/members.js'

const SESSION_KEY = randomBytes(32).toString('base64')

describe('term kalender mandiri (0.9.0)', () => {
	test('batas Ganjil/Genap dan tahun ajaran baru', () => {
		expect(calendarTermForDate('2026-12-31')).toMatchObject({
			termName: 'Ganjil-2026/2027',
			startsOn: '2026-07-01',
			endsOn: '2026-12-31',
		})
		expect(calendarTermForDate('2027-01-01')).toMatchObject({
			termName: 'Genap-2026/2027',
			startsOn: '2027-01-01',
			endsOn: '2027-06-30',
		})
		expect(calendarTermForDate('2027-07-01')).toMatchObject({
			termName: 'Ganjil-2027/2028',
			startsOn: '2027-07-01',
			endsOn: '2027-12-31',
		})
	})
})

// Integrasi MariaDB sungguhan: hanya jalan bila env uji disetel
// eksplisit dan nama DB berpola uji, pola standalone.test.ts.
//   PERPUS_GENAP_TEST=1 DB_HOST=127.0.0.1 DB_PORT=3306 \
//   DB_USER=root DB_PASSWORD= DB_NAME=gezyperpus_genap_test bun test
const integration =
	process.env.PERPUS_GENAP_TEST === '1' &&
	/_test$/.test(process.env.DB_NAME ?? '')

describe.skipIf(!integration)('ganti semester Genap: integrasi MariaDB', () => {
	const pool: DbPool = createPool({
		port: 3224,
		dbHost: process.env.DB_HOST ?? '127.0.0.1',
		dbPort: Number(process.env.DB_PORT ?? 3306),
		dbUser: process.env.DB_USER ?? 'root',
		dbPassword: process.env.DB_PASSWORD ?? '',
		dbName: process.env.DB_NAME as string,
	})

	afterAll(async () => {
		await pool.end()
	})

	async function clean(): Promise<void> {
		await runMigrations(pool, join(import.meta.dir, '..', 'migrations'))
		for (const table of [
			'notifications',
			'reservations',
			'loans',
			'copies',
			'books',
			'enrollments',
			'classes',
			'terms',
			'academic_years',
			'sessions',
			'login_states',
			'sync_runs',
			'users',
		]) {
			await pool.query(`DELETE FROM ${table}`)
		}
	}

	async function insert(sql: string, params: unknown[]): Promise<number> {
		const [r] = await pool.query<ResultSetHeader>(sql, params)
		return r.insertId
	}

	async function seedUser(input: {
		subject: string | null
		centralId: number | null
		name: string
		username: string
		role: string
		centralRole?: string | null
	}): Promise<number> {
		return insert(
			`INSERT INTO users
				(idp_subject, central_user_id, full_name, username, role,
				 central_role, status)
			 VALUES (?, ?, ?, ?, ?, ?, 'active')`,
			[
				input.subject,
				input.centralId,
				input.name,
				input.username,
				input.role,
				input.centralRole ?? null,
			],
		)
	}

	async function seedYearTerm(input: {
		centralId: number | null
		termName: string
		startsOn: string
		endsOn: string
	}): Promise<number> {
		const yearId = await insert(
			"INSERT INTO academic_years (name, starts_on, ends_on) VALUES ('2026/2027', '2026-07-01', '2027-06-30')",
			[],
		)
		return insert(
			'INSERT INTO terms (academic_year_id, central_id, name, starts_on, ends_on) VALUES (?, ?, ?, ?, ?)',
			[yearId, input.centralId, input.termName, input.startsOn, input.endsOn],
		)
	}

	async function seedBookCopy(
		title: string,
		typeCode: string,
		barcode: string,
		status = 'tersedia',
	): Promise<{ bookId: number; copyId: number }> {
		const [types] = await pool.query<(RowDataPacket & { id: number })[]>(
			'SELECT id FROM collection_types WHERE code = ?',
			[typeCode],
		)
		const bookId = await insert(
			'INSERT INTO books (title, collection_type_id) VALUES (?, ?)',
			[title, Number(types[0]?.id)],
		)
		const copyId = await insert(
			'INSERT INTO copies (book_id, barcode, status) VALUES (?, ?, ?)',
			[bookId, barcode, status],
		)
		return { bookId, copyId }
	}

	test('sinkronisasi Genap tidak menggandakan pinjaman, riwayat Ganjil utuh, reservasi lulusan batal', async () => {
		await clean()
		const termGanjil = await seedYearTerm({
			centralId: 3,
			termName: 'Ganjil-2026/2027',
			startsOn: '2026-07-01',
			endsOn: '2026-12-31',
		})
		const kelasGanjil = await insert(
			'INSERT INTO classes (term_id, central_id, name, grade_level) VALUES (?, 50, ?, 7)',
			[termGanjil, 'VII-5'],
		)
		const petugas = await seedUser({
			subject: null,
			centralId: null,
			name: 'Petugas Uji',
			username: 'petugasuji',
			role: 'petugas',
		})
		await seedUser({
			subject: '100',
			centralId: 100,
			name: 'Guru Wali',
			username: 'guru1',
			role: 'guru',
			centralRole: 'guru',
		})
		const murid = await seedUser({
			subject: '200',
			centralId: 200,
			name: 'Murid Satu',
			username: '00123',
			role: 'murid',
			centralRole: 'murid',
		})
		const lulusan = await seedUser({
			subject: '201',
			centralId: 201,
			name: 'Murid Lulus',
			username: '00201',
			role: 'murid',
			centralRole: 'murid',
		})
		await insert(
			"INSERT INTO enrollments (student_id, class_id, term_id, central_id, status) VALUES (?, ?, ?, 900, 'active')",
			[murid, kelasGanjil, termGanjil],
		)
		await insert(
			"INSERT INTO enrollments (student_id, class_id, term_id, central_id, status) VALUES (?, ?, ?, 901, 'active')",
			[lulusan, kelasGanjil, termGanjil],
		)
		// Pinjaman aktif + riwayat kembali semester Ganjil.
		const aktif = await seedBookCopy(
			'Buku Aktif',
			'umum',
			'UJI-AKTIF',
			'dipinjam',
		)
		const loanAktif = await insert(
			`INSERT INTO loans
				(copy_id, member_id, borrowed_at, due_at, status, created_by)
			 VALUES (?, ?, '2026-12-01 02:00:00', '2026-12-08 16:59:59', 'aktif', ?)`,
			[aktif.copyId, murid, petugas],
		)
		const riwayat = await seedBookCopy('Buku Riwayat', 'umum', 'UJI-RIWAYAT')
		const loanRiwayat = await insert(
			`INSERT INTO loans
				(copy_id, member_id, borrowed_at, due_at, returned_at,
				 fine_amount, status, created_by, returned_by)
			 VALUES (?, ?, '2026-11-02 02:00:00', '2026-11-09 16:59:59',
				 '2026-11-09 03:00:00', 0, 'kembali', ?, ?)`,
			[riwayat.copyId, murid, petugas, petugas],
		)
		// Reservasi siap lulusan menahan eksemplar; murid aktif mengantre.
		const antre = await seedBookCopy(
			'Buku Antre',
			'umum',
			'UJI-ANTRE',
			'direservasi',
		)
		const reservasiLulusan = await insert(
			`INSERT INTO reservations
				(book_id, member_id, reserved_at, status, ready_copy_id, ready_until)
			 VALUES (?, ?, '2026-12-20 02:00:00', 'siap', ?, '2027-01-10 16:59:59')`,
			[antre.bookId, lulusan, antre.copyId],
		)
		const reservasiMurid = await insert(
			`INSERT INTO reservations (book_id, member_id, reserved_at, status)
			 VALUES (?, ?, '2026-12-21 02:00:00', 'menunggu')`,
			[antre.bookId, murid],
		)

		const json = (body: unknown) =>
			Promise.resolve(
				new Response(JSON.stringify(body), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
			)
		const fakeFetch = (url: string): Promise<Response> => {
			if (url.includes('/oauth/token'))
				return json({ access_token: 'token-uji' })
			if (url.includes('/periods/active')) {
				return json({
					period: { id: 4, academic_year: '2026/2027', semester: 'Genap' },
				})
			}
			if (url.includes('/classes?')) {
				return json({
					classes: [
						{
							id: 60,
							period_id: 4,
							code: '7.5',
							name: 'Kelas 7.5',
							wali: { sub: '100', name: 'Guru Wali', username: 'guru1' },
						},
					],
				})
			}
			if (url.includes('/teachers?')) {
				return json({
					teachers: [{ sub: '100', name: 'Guru Wali', username: 'guru1' }],
				})
			}
			if (url.includes('/student-enrollments?')) {
				return json({
					enrollments: [
						{
							id: 902,
							student_user_id: 200,
							class_id: 60,
							class_code: '7.5',
							student_nama: 'Murid Satu',
							left_at: null,
						},
					],
				})
			}
			if (url.includes('/classes/60/students')) {
				return json({
					students: [{ sub: '200', name: 'Murid Satu', username: '00123' }],
				})
			}
			if (url.includes('/users/100')) {
				return json({
					user: {
						sub: '100',
						name: 'Guru Wali',
						username: 'guru1',
						roles: ['guru'],
						status: 'aktif',
					},
				})
			}
			if (url.includes('/users/200')) {
				return json({
					user: {
						sub: '200',
						name: 'Murid Satu',
						username: '00123',
						roles: ['murid'],
						status: 'aktif',
						parents: [],
					},
				})
			}
			return json({})
		}
		const config = loadGezyLoginConfig({
			SESSION_KEY,
			GEZYLOGIN_CLIENT_SECRET: 'rahasia-uji',
		})
		const report = await runSync(pool, config, {
			mode: 'terapkan',
			triggeredBy: { id: petugas },
			fetchFn: fakeFetch,
		})
		expect(report.status).toBe('selesai')
		expect(report.catatan.join(' ')).toContain(
			'enrolmen aktif term lama ditutup',
		)
		expect(report.catatan.join(' ')).toContain(
			'reservasi anggota nonaktif dibatalkan',
		)

		// Enrolmen: Ganjil moved (tersimpan), Genap active, satu aktif.
		const [enrolRows] = await pool.query<
			(RowDataPacket & { term_name: string; status: string })[]
		>(
			`SELECT t.name AS term_name, e.status FROM enrollments e
			 JOIN terms t ON t.id = e.term_id
			 WHERE e.student_id = ? ORDER BY t.id`,
			[murid],
		)
		expect(enrolRows.map((r) => [r.term_name, r.status])).toEqual([
			['Ganjil-2026/2027', 'moved'],
			['Genap-2026/2027', 'active'],
		])

		// Tampilan pinjaman tidak dobel: 2 baris (aktif + riwayat),
		// kelas term terbaru, riwayat Ganjil utuh.
		const [loanRows] = await pool.query<RowDataPacket[]>(
			`${LOAN_SELECT} WHERE l.member_id = ? ORDER BY l.id`,
			[murid],
		)
		expect(loanRows).toHaveLength(2)
		expect(loanRows.map((r) => r.class_name)).toEqual(['VII-5', 'VII-5'])
		const viewAktif = await getLoan(pool, loanAktif)
		expect(viewAktif?.className).toBe('VII-5')
		const viewRiwayat = await getLoan(pool, loanRiwayat)
		expect(viewRiwayat?.status).toBe('kembali')
		expect((await memberSummary(pool, murid))?.className).toBe('VII-5')

		// Lulusan nonaktif, reservasinya batal, antrean diteruskan.
		const [lulusanRows] = await pool.query<
			(RowDataPacket & { status: string })[]
		>('SELECT status FROM users WHERE id = ?', [lulusan])
		expect(lulusanRows[0]?.status).toBe('deactivated')
		const [reservasiRows] = await pool.query<
			(RowDataPacket & {
				id: number
				status: string
				ready_copy_id: number | null
			})[]
		>('SELECT id, status, ready_copy_id FROM reservations ORDER BY id')
		expect(reservasiRows.map((r) => [Number(r.id), r.status])).toEqual([
			[reservasiLulusan, 'batal'],
			[reservasiMurid, 'siap'],
		])
		expect(Number(reservasiRows[1]?.ready_copy_id)).toBe(antre.copyId)
	})

	test('mandiri melewati batas term: Paket tetap bisa dipinjam, kelas/enrolmen tersalin', async () => {
		await clean()
		const termGanjil = await seedYearTerm({
			centralId: null,
			termName: 'Ganjil-2026/2027',
			startsOn: '2026-07-01',
			endsOn: '2026-12-31',
		})
		const kelas = await insert(
			'INSERT INTO classes (term_id, central_id, name, grade_level) VALUES (?, NULL, ?, 7)',
			[termGanjil, 'VII-1'],
		)
		const petugas = await seedUser({
			subject: null,
			centralId: null,
			name: 'Petugas Mandiri',
			username: 'petugasmandiri',
			role: 'petugas',
		})
		const murid = await seedUser({
			subject: null,
			centralId: null,
			name: 'Murid Mandiri',
			username: '00999',
			role: 'murid',
		})
		await insert(
			"INSERT INTO enrollments (student_id, class_id, term_id, central_id, status) VALUES (?, ?, ?, NULL, 'active')",
			[murid, kelas, termGanjil],
		)
		await seedBookCopy('Paket Matematika', 'paket', 'PKT-1')
		await seedBookCopy('Paket IPA', 'paket', 'PKT-2')

		// 5 Jan 2027: term Ganjil sudah berakhir, belum ada term Genap.
		const hasil = await borrowCopy(pool, {
			barcode: 'PKT-1',
			memberId: murid,
			username: null,
			actorId: petugas,
			now: new Date('2027-01-05T02:00:00Z'),
		})
		expect(hasil.loan.className).toBe('VII-1')
		expect(hasil.loan.dueAt.startsWith('2027-06-30')).toBe(true)

		const [termRows] = await pool.query<
			(RowDataPacket & { name: string; central_id: number | null })[]
		>('SELECT name, central_id FROM terms ORDER BY id')
		expect(termRows.map((r) => r.name)).toEqual([
			'Ganjil-2026/2027',
			'Genap-2026/2027',
		])
		expect(termRows[1]?.central_id).toBeNull()
		const [enrolRows] = await pool.query<
			(RowDataPacket & {
				term_name: string
				status: string
				class_name: string
			})[]
		>(
			`SELECT t.name AS term_name, e.status, c.name AS class_name
			 FROM enrollments e
			 JOIN terms t ON t.id = e.term_id
			 JOIN classes c ON c.id = e.class_id
			 WHERE e.student_id = ? ORDER BY t.id`,
			[murid],
		)
		expect(enrolRows.map((r) => [r.term_name, r.status, r.class_name])).toEqual(
			[
				['Ganjil-2026/2027', 'moved', 'VII-1'],
				['Genap-2026/2027', 'active', 'VII-1'],
			],
		)
		expect((await memberSummary(pool, murid))?.className).toBe('VII-1')

		// Idempoten: pinjam Paket kedua tidak membuat term lagi.
		await borrowCopy(pool, {
			barcode: 'PKT-2',
			memberId: murid,
			username: null,
			actorId: petugas,
			now: new Date('2027-01-06T02:00:00Z'),
		})
		const [countRows] = await pool.query<(RowDataPacket & { total: number })[]>(
			'SELECT COUNT(*) AS total FROM terms',
		)
		expect(Number(countRows[0]?.total)).toBe(2)
	})

	test('term pusat yang berakhir tidak digulirkan lokal', async () => {
		await clean()
		const termPusat = await seedYearTerm({
			centralId: 3,
			termName: 'Ganjil-2026/2027',
			startsOn: '2026-07-01',
			endsOn: '2026-12-31',
		})
		const hasil = await ensureCurrentTermId(
			pool,
			new Date('2027-01-05T02:00:00Z'),
			{ createIfMissing: false },
		)
		expect(hasil).toBe(termPusat)
		const [countRows] = await pool.query<(RowDataPacket & { total: number })[]>(
			'SELECT COUNT(*) AS total FROM terms',
		)
		expect(Number(countRows[0]?.total)).toBe(1)
	})
})
