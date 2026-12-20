import { afterAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { GezyLoginClient } from '../src/auth/gezylogin.js'
import { hashPassword, verifyPassword } from '../src/auth/local.js'
import { SessionService } from '../src/auth/sessions.js'
import { loadGezyLoginConfig } from '../src/config.js'
import { runMigrations } from '../src/db/migrate.js'
import { createPool, type DbPool } from '../src/db/pool.js'
import { createApiApp } from '../src/http/api-routes.js'
import { createAuthApp } from '../src/http/auth-routes.js'
import { parseCsv } from '../src/local/members.js'
import { SchoolNameService } from '../src/school/school-name.js'
import { createApp } from '../src/server.js'

const SESSION_KEY = randomBytes(32).toString('base64')

describe('paket mandiri: konfigurasi + CSV + hash (0.7.0)', () => {
	test('mode mandiri dari konfigurasi GezyLogin kosong', () => {
		// Env tidak ditulis: kontrak terintegrasi lama utuh.
		expect(loadGezyLoginConfig({ SESSION_KEY }).integrated).toBe(true)
		expect(
			loadGezyLoginConfig({ SESSION_KEY, GEZYLOGIN_ISSUER: 'https://sso.x' })
				.integrated,
		).toBe(true)
		// Dikosongkan eksplisit / dimatikan: mandiri.
		const mandiri = loadGezyLoginConfig({ SESSION_KEY, GEZYLOGIN_ISSUER: '' })
		expect(mandiri.integrated).toBe(false)
		expect(mandiri.issuer).toBe('')
		expect(
			loadGezyLoginConfig({ SESSION_KEY, GEZYLOGIN_ENABLED: 'false' })
				.integrated,
		).toBe(false)
	})

	test('parser CSV: kutip, koma di dalam kutip, CRLF, BOM, NIS nol depan', () => {
		const rows = parseCsv(
			'\uFEFFusername,nama,kelas\r\n"00123","Sari, S.Pd.","7.1"\r\n00456,Budi,7.1\n',
		)
		expect(rows).toEqual([
			['username', 'nama', 'kelas'],
			['00123', 'Sari, S.Pd.', '7.1'],
			['00456', 'Budi', '7.1'],
		])
	})

	test('hash kata sandi argon2id terverifikasi', async () => {
		const hash = await hashPassword('rahasia-kuat')
		expect(hash.startsWith('$argon2id$')).toBe(true)
		expect(await verifyPassword('rahasia-kuat', hash)).toBe(true)
		expect(await verifyPassword('salah', hash)).toBe(false)
	})
})

// Integrasi MariaDB sungguhan: hanya jalan bila env uji disetel
// eksplisit dan nama DB berpola uji, supaya suite biasa tidak
// menyentuh database aplikasi.
//   PERPUS_STANDALONE_TEST=1 DB_HOST=127.0.0.1 DB_PORT=3306 \
//   DB_USER=root DB_PASSWORD= DB_NAME=gezyperpus_mandiri_test bun test
const integration =
	process.env.PERPUS_STANDALONE_TEST === '1' &&
	/_test$/.test(process.env.DB_NAME ?? '')

describe.skipIf(!integration)('paket mandiri: integrasi MariaDB', () => {
	const pool: DbPool = createPool({
		port: 3026,
		dbHost: process.env.DB_HOST ?? '127.0.0.1',
		dbPort: Number(process.env.DB_PORT ?? 3306),
		dbUser: process.env.DB_USER ?? 'root',
		dbPassword: process.env.DB_PASSWORD ?? '',
		dbName: process.env.DB_NAME as string,
	})
	const config = loadGezyLoginConfig({ SESSION_KEY, GEZYLOGIN_ISSUER: '' })
	const client = new GezyLoginClient(config)
	const sessions = new SessionService(pool, client, config.sessionKey, {
		cookieSecure: false,
	})
	const schoolName = new SchoolNameService(pool, config)
	const app = createApp(pool, createAuthApp(pool, config, client, sessions), {
		apiApp: createApiApp(pool, { sessions, config, schoolName }),
	})

	afterAll(async () => {
		await pool.end()
	})

	async function call(
		path: string,
		cookie: string | null,
		init: RequestInit = {},
	): Promise<{
		status: number
		// biome-ignore lint/suspicious/noExplicitAny: body JSON tes dibaca longgar
		body: Record<string, any>
		cookie: string | null
	}> {
		const headers = new Headers(init.headers)
		if (cookie) headers.set('cookie', cookie)
		const res = await app.handle(
			new Request(`http://localhost${path}`, { ...init, headers }),
		)
		const setCookie = res.headers.get('set-cookie')
		return {
			status: res.status,
			body: await res.json().catch(() => null),
			cookie: setCookie ? (setCookie.split(';')[0] as string) : cookie,
		}
	}
	const json = (data: unknown): RequestInit => ({
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(data),
	})

	test('alur mandiri ujung-ke-ujung', async () => {
		await runMigrations(pool, join(import.meta.dir, '..', 'migrations'))
		const { ensureSeedAdmin } = await import('../src/auth/local.js')
		await ensureSeedAdmin(pool)

		// Mode mandiri terbaca tanpa sesi; SSO ditolak beralasan.
		const mode = await call('/api/v1/mode', null)
		expect(mode.body.integrated).toBe(false)
		const sso = await app.handle(new Request('http://localhost/auth/sso/start'))
		expect(sso.status).toBe(400)

		// Login admin awal wajib ganti sandi.
		const login = await call(
			'/auth/local/login',
			null,
			json({ username: 'admin', password: 'admin123' }),
		)
		expect(login.status).toBe(200)
		expect(login.body.mustChangePassword).toBe(true)
		const cookie = login.cookie as string
		const ganti = await call(
			'/auth/local/change-password',
			cookie,
			json({ currentPassword: 'admin123', newPassword: 'sandi-admin-kuat' }),
		)
		expect(ganti.status).toBe(200)

		// CRUD kelas + anggota.
		const kelas = await call(
			'/api/v1/admin/classes',
			cookie,
			json({ name: '7.1', gradeLevel: 7 }),
		)
		expect(kelas.status).toBe(201)
		const anggota = await call(
			'/api/v1/admin/members',
			cookie,
			json({
				fullName: 'Sari Murid',
				username: '00123',
				role: 'murid',
				classId: kelas.body.id,
			}),
		)
		expect(anggota.status).toBe(201)
		const anggotaId = anggota.body.id as number

		// Hapus kelas berisi ditolak beralasan.
		const hapusKelas = await call(
			`/api/v1/admin/classes/${kelas.body.id}`,
			cookie,
			{
				method: 'DELETE',
			},
		)
		expect(hapusKelas.status).toBe(409)
		expect(hapusKelas.body.error.message).toContain('masih berisi')

		// Impor CSV tempel: 1 dibuat, 1 diperbarui, 1 gagal beralasan,
		// kelas baru dibuatkan dan dilaporkan.
		const impor = await call(
			'/api/v1/admin/members/import',
			cookie,
			json({
				csv: [
					'username,nama,peran,kelas,phone,email,password',
					'00456,Budi Murid,murid,7.2,,,',
					'00123,Sari Murid Baru,,7.1,08123,,',
					',Tanpa Username,murid,7.1,,,',
				].join('\n'),
			}),
		)
		expect(impor.status).toBe(200)
		expect(impor.body.dibuat).toBe(1)
		expect(impor.body.diperbarui).toBe(1)
		expect(impor.body.gagal).toBe(1)
		expect(impor.body.kelasDibuat).toEqual(['7.2'])
		expect(impor.body.barisGagal[0].alasan).toContain('username kosong')

		// Impor unggah berkas (multipart) juga jalan.
		const fd = new FormData()
		fd.append(
			'file',
			new File(['username,nama\n00789,Citra Murid\n'], 'anggota.csv', {
				type: 'text/csv',
			}),
		)
		const imporFile = await call('/api/v1/admin/members/import', cookie, {
			method: 'POST',
			body: fd,
		})
		expect(imporFile.body.dibuat).toBe(1)

		// Anggota berriwayat sirkulasi tidak bisa dihapus.
		const [types] = await pool.query<(RowDataPacket & { id: number })[]>(
			"SELECT id FROM collection_types WHERE code = 'umum'",
		)
		const [book] = await pool.query<ResultSetHeader>(
			'INSERT INTO books (title, collection_type_id) VALUES (?, ?)',
			['Buku Uji', (types[0] as { id: number }).id],
		)
		const [copy] = await pool.query<ResultSetHeader>(
			`INSERT INTO copies (book_id, barcode) VALUES (?, 'UJI-001')`,
			[book.insertId],
		)
		const [adminRows] = await pool.query<(RowDataPacket & { id: number })[]>(
			"SELECT id FROM users WHERE username = 'admin'",
		)
		await pool.query(
			`INSERT INTO loans (copy_id, member_id, borrowed_at, due_at, returned_at, status, created_by)
			 VALUES (?, ?, NOW(), NOW(), NOW(), 'kembali', ?)`,
			[copy.insertId, anggotaId, (adminRows[0] as { id: number }).id],
		)
		const hapus = await call(`/api/v1/admin/members/${anggotaId}`, cookie, {
			method: 'DELETE',
		})
		expect(hapus.status).toBe(409)
		expect(hapus.body.error.message).toContain('Nonaktifkan')

		// Saklar false mengunci CRUD + impor; reset/nonaktif jalan.
		await schoolName.storeProfile({
			name: null,
			footerText: null,
			localMasterManagement: false,
		})
		const terkunci = await call(
			'/api/v1/admin/members',
			cookie,
			json({ fullName: 'X', username: 'x1' }),
		)
		expect(terkunci.status).toBe(403)
		expect(terkunci.body.error.code).toBe('LOCAL_MASTER_READ_ONLY')
		const reset = await call(
			`/api/v1/admin/members/${anggotaId}/reset-password`,
			cookie,
			json({ password: 'sandi-baru-kuat' }),
		)
		expect(reset.status).toBe(200)
		const nonaktif = await call(
			`/api/v1/admin/members/${anggotaId}/status`,
			cookie,
			json({ status: 'deactivated' }),
		)
		expect(nonaktif.status).toBe(200)
		await schoolName.storeProfile({
			name: null,
			footerText: null,
			localMasterManagement: true,
		})
	}, 60000)
})
