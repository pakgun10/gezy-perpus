/**
 * Foto profil pusat (0.10.0, kontrak GezyLogin 1.51.0 §7i):
 * klaim picture + penanda Directory has_photo/picture_updated_at,
 * salinan lokal di user_photos, bulatan foto header kanan +
 * inisial cadangan, foto lokal lama tidak ditimpa diam-diam,
 * mode mandiri tetap jalan.
 *
 * Integrasi MariaDB hanya jalan bila env uji disetel eksplisit:
 *   PERPUS_FOTO_TEST=1 DB_HOST=127.0.0.1 DB_PORT=3306 \
 *   DB_USER=root DB_PASSWORD= DB_NAME=gezyperpus_foto_test \
 *   bun test tests/foto-profil.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { GezyLoginClient } from '../src/auth/gezylogin.js'
import { SessionService } from '../src/auth/sessions.js'
import { loadGezyLoginConfig } from '../src/config.js'
import { runMigrations } from '../src/db/migrate.js'
import { createPool, type DbPool } from '../src/db/pool.js'
import { parseTeachers } from '../src/directory/client.js'
import { runSync } from '../src/directory/sync.js'
import { createAuthApp } from '../src/http/auth-routes.js'
import {
	decideCentralPhoto,
	getPhotoMeta,
	refreshPhotoFromPicture,
	resolvePictureUrl,
	sniffPhotoMime,
	storeCentralPhoto,
} from '../src/users/photo.js'

// WebP 1x1 valid (magic bytes RIFF/WEBP).
const WEBP_1PX = Buffer.from(
	'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=',
	'base64',
)

describe('keputusan foto pusat (murni)', () => {
	test('penanda tidak dikirim -> pertahankan; belum berfoto -> lokal utuh, salinan pusat dihapus', () => {
		expect(
			decideCentralPhoto({
				hasPhoto: undefined,
				centralUpdatedAt: null,
				local: null,
			}),
		).toBe('pertahankan')
		expect(
			decideCentralPhoto({
				hasPhoto: false,
				centralUpdatedAt: null,
				local: {
					userId: 1,
					source: 'lokal',
					centralUpdatedAt: null,
					pictureRef: null,
					mime: 'image/webp',
					updatedAt: new Date(),
				},
			}),
		).toBe('pertahankan')
		expect(
			decideCentralPhoto({
				hasPhoto: false,
				centralUpdatedAt: '2026-12-24T01:00:00.000Z',
				local: {
					userId: 1,
					source: 'pusat',
					centralUpdatedAt: '2026-12-23T01:00:00.000Z',
					pictureRef: null,
					mime: 'image/webp',
					updatedAt: new Date(),
				},
			}),
		).toBe('hapus-salinan-pusat')
	})

	test('berfoto: unduh bila belum ada/berubah, sudah-sama bila penanda sama', () => {
		expect(
			decideCentralPhoto({
				hasPhoto: true,
				centralUpdatedAt: '2026-12-23T01:00:00.000Z',
				local: null,
			}),
		).toBe('unduh')
		expect(
			decideCentralPhoto({
				hasPhoto: true,
				centralUpdatedAt: '2026-12-23T01:00:00.000Z',
				local: {
					userId: 1,
					source: 'pusat',
					centralUpdatedAt: '2026-12-23T01:00:00.000Z',
					pictureRef: null,
					mime: 'image/webp',
					updatedAt: new Date(),
				},
			}),
		).toBe('sudah-sama')
	})

	test('picture hanya origin GezyLogin; sniff magic bytes menolak SVG', () => {
		expect(
			resolvePictureUrl(
				'https://sso.pakgun.web.id/api/directory/users/42/photo?v=1766509200',
				['https://sso.pakgun.web.id'],
			),
		).toContain('/api/directory/users/42/photo')
		expect(
			resolvePictureUrl('https://jahat.example/foto.webp', [
				'https://sso.pakgun.web.id',
			]),
		).toBeNull()
		expect(sniffPhotoMime(WEBP_1PX)).toBe('image/webp')
		expect(sniffPhotoMime(Buffer.from('<svg onload=alert(1)>'))).toBeNull()
	})

	test('parser Directory membaca penanda foto hanya bila field ada', () => {
		const [berfoto] = parseTeachers([
			{
				sub: '501',
				name: 'Guru Satu',
				username: '198001',
				has_photo: true,
				photo_updated_at: '2026-12-23T01:00:00.000Z',
				picture:
					'https://sso.pakgun.web.id/api/directory/users/501/photo?v=1766509200',
				picture_updated_at: '2026-12-23T01:00:00.000Z',
			},
		])
		expect(berfoto?.hasPhoto).toBe(true)
		expect(berfoto?.pictureUpdatedAt).toBe('2026-12-23T01:00:00.000Z')
		const [lama] = parseTeachers([
			{ sub: '502', name: 'Guru Dua', username: '198002' },
		])
		expect(lama?.hasPhoto).toBeUndefined()
	})
})

describe('header berfoto di index.html', () => {
	test('bulatan akun + menu akun + inisial cadangan + versi 0.10.0', async () => {
		const html = await readFile(
			join(import.meta.dir, '..', 'index.html'),
			'utf8',
		)
		expect(html).toContain('id="account-btn"')
		expect(html).toContain('id="account-panel"')
		expect(html).toContain('avatarInnerHtml')
		expect(html).toContain('me.photoUrl')
		expect(html).toContain('Versi 0.10.0')
	})
})

const integration =
	process.env.PERPUS_FOTO_TEST === '1' &&
	/_test$/.test(process.env.DB_NAME ?? '')

describe.skipIf(!integration)('foto profil: integrasi MariaDB', () => {
	const pool: DbPool = createPool({
		port: 3226,
		dbHost: process.env.DB_HOST ?? '127.0.0.1',
		dbPort: Number(process.env.DB_PORT ?? 3306),
		dbUser: process.env.DB_USER ?? 'root',
		dbPassword: process.env.DB_PASSWORD ?? '',
		dbName: process.env.DB_NAME as string,
	})
	const SESSION_KEY = randomBytes(32).toString('base64')
	const config = loadGezyLoginConfig({
		SESSION_KEY,
		GEZYLOGIN_ISSUER: 'https://sso.contoh.test',
		GEZYLOGIN_CLIENT_SECRET: 'rahasia-uji',
	})
	let guruId = 0
	let unduhanFoto = 0
	const directoryState = {
		guruHasPhoto: true,
		guruPhotoUpdatedAt: '2026-12-23T01:00:00.000Z' as string | null,
	}

	function json(body: unknown, status = 200): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: { 'content-type': 'application/json' },
		})
	}

	async function mockFetch(url: string): Promise<Response> {
		const u = new URL(url)
		if (u.pathname === '/oauth/token') return json({ access_token: 'tok' })
		if (u.pathname.endsWith('/photo')) {
			unduhanFoto += 1
			return new Response(new Uint8Array(WEBP_1PX), {
				headers: { 'content-type': 'image/webp' },
			})
		}
		switch (u.pathname) {
			case '/api/directory/periods/active':
				return json({
					period: {
						id: 10,
						academic_year: '2026/2027',
						semester: 'Ganjil',
						starts_on: '2026-07-01',
						ends_on: '2026-12-31',
					},
				})
			case '/api/directory/classes':
				return json({
					classes: [
						{
							id: 200,
							period_id: 10,
							code: '7.1',
							name: 'Kelas 7.1',
							wali: { sub: '501', name: 'Guru Satu', username: '198001' },
						},
					],
				})
			case '/api/directory/teachers':
				return json({
					teachers: [
						{
							sub: '501',
							name: 'Guru Satu',
							username: '198001',
							has_photo: directoryState.guruHasPhoto,
							photo_updated_at: directoryState.guruPhotoUpdatedAt,
							picture: directoryState.guruHasPhoto
								? 'https://sso.contoh.test/api/directory/users/501/photo?v=1766509200'
								: null,
							picture_updated_at: directoryState.guruPhotoUpdatedAt,
						},
					],
				})
			case '/api/directory/staff':
				return json({ staff: [] })
			case '/api/directory/student-enrollments':
				return json({
					enrollments: [
						{
							id: 800,
							student_user_id: 601,
							class_id: 200,
							left_at: null,
						},
					],
				})
			case '/api/directory/classes/200/students':
				return json({
					students: [
						{
							sub: '601',
							name: 'Murid Satu',
							username: '00123',
							nis: '00123',
							has_photo: false,
							photo_updated_at: null,
							picture: null,
							picture_updated_at: null,
						},
					],
				})
			case '/api/directory/users/501':
				return json({
					user: {
						sub: '501',
						name: 'Guru Satu',
						username: '198001',
						roles: ['guru'],
						status: 'aktif',
					},
				})
			case '/api/directory/users/601':
				return json({
					user: {
						sub: '601',
						name: 'Murid Satu',
						username: '00123',
						roles: ['murid'],
						status: 'aktif',
						identities: [{ type: 'NIS', value: '00123' }],
					},
				})
			default:
				return json({ error: 'x' }, 404)
		}
	}

	beforeAll(async () => {
		await runMigrations(pool, join(import.meta.dir, '..', 'migrations'))
		for (const table of [
			'user_photos',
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
			await pool.query(`DELETE FROM ${table}`).catch(() => {})
		}
		const [r] = await pool.query<ResultSetHeader>(
			`INSERT INTO users (idp_subject, central_user_id, full_name, username, role, status)
			 VALUES ('501', 501, 'Guru Satu', '198001', 'guru', 'active')`,
		)
		guruId = r.insertId
	})

	afterAll(async () => {
		await pool.end()
	})

	test('picture tidak ada/null mempertahankan foto lokal; picture pusat menyalin', async () => {
		await pool.query(
			`INSERT INTO user_photos (user_id, data, mime, source) VALUES (?, ?, 'image/webp', 'lokal')`,
			[guruId, WEBP_1PX],
		)
		const bases = ['https://sso.contoh.test']
		expect(
			await refreshPhotoFromPicture(pool, {
				userId: guruId,
				picture: undefined,
				bases,
				getToken: async () => 'tok',
				fetchFn: async () => {
					throw new Error('tidak boleh dipanggil')
				},
			}),
		).toBe('dilewati')
		expect(
			await refreshPhotoFromPicture(pool, {
				userId: guruId,
				picture: null,
				pictureUpdatedAt: null,
				bases,
				getToken: async () => 'tok',
				fetchFn: async () => {
					throw new Error('tidak boleh dipanggil')
				},
			}),
		).toBe('dilewati')
		expect((await getPhotoMeta(pool, guruId))?.source).toBe('lokal')

		let tokenTerkirim = ''
		expect(
			await refreshPhotoFromPicture(pool, {
				userId: guruId,
				picture:
					'https://sso.contoh.test/api/directory/users/501/photo?v=1766509200',
				pictureUpdatedAt: '2026-12-23T01:00:00.000Z',
				bases,
				getToken: async () => 'token-directory-uji',
				fetchFn: async (_url, init) => {
					tokenTerkirim =
						(init?.headers as Record<string, string>)?.authorization ?? ''
					return new Response(new Uint8Array(WEBP_1PX), {
						headers: { 'content-type': 'image/webp' },
					})
				},
			}),
		).toBe('diperbarui')
		expect(tokenTerkirim).toBe('Bearer token-directory-uji')
		expect((await getPhotoMeta(pool, guruId))?.source).toBe('pusat')
	})

	test('/auth/me membawa photoUrl; /auth/me/photo hanya pemilik; mandiri photoUrl null', async () => {
		const client = new GezyLoginClient(config)
		const sessions = new SessionService(pool, client, config.sessionKey, {
			cookieSecure: false,
		})
		const app = createAuthApp(pool, config, client, sessions)
		const session = await sessions.createSession(guruId, {
			accessToken: 'a',
			idToken: 'i',
			refreshToken: null,
			expiresIn: 900,
		})
		const cookie = session.cookie.split(';')[0] as string
		const meRes = await app.handle(
			new Request('http://localhost/auth/me', { headers: { cookie } }),
		)
		expect(meRes.status).toBe(200)
		const me = (await meRes.json()) as { photoUrl: string | null }
		expect(me.photoUrl).toContain('/auth/me/photo?v=')
		const fotoRes = await app.handle(
			new Request('http://localhost/auth/me/photo', { headers: { cookie } }),
		)
		expect(fotoRes.status).toBe(200)
		expect(fotoRes.headers.get('content-type')).toBe('image/webp')
		const tanpaLogin = await app.handle(
			new Request('http://localhost/auth/me/photo'),
		)
		expect(tanpaLogin.status).toBe(401)

		// Mode mandiri: pengguna lokal tanpa foto -> photoUrl null,
		// /auth/me tetap jalan (inisial tampil di header).
		const [r] = await pool.query<ResultSetHeader>(
			`INSERT INTO users (idp_subject, full_name, username, role, status)
			 VALUES ('lokal:petugas1', 'Petugas Lokal', 'petugas1', 'petugas', 'active')`,
		)
		const mandiriConfig = loadGezyLoginConfig({
			SESSION_KEY,
			GEZYLOGIN_ISSUER: '',
		})
		const mandiriClient = new GezyLoginClient(mandiriConfig)
		const mandiriSessions = new SessionService(
			pool,
			mandiriClient,
			mandiriConfig.sessionKey,
			{ cookieSecure: false },
		)
		const mandiriApp = createAuthApp(
			pool,
			mandiriConfig,
			mandiriClient,
			mandiriSessions,
		)
		const sesiMandiri = await mandiriSessions.createSession(r.insertId, {
			accessToken: 'a',
			idToken: 'i',
			refreshToken: null,
			expiresIn: 900,
		})
		const meMandiriRes = await mandiriApp.handle(
			new Request('http://localhost/auth/me', {
				headers: { cookie: sesiMandiri.cookie.split(';')[0] as string },
			}),
		)
		expect(meMandiriRes.status).toBe(200)
		const meMandiri = (await meMandiriRes.json()) as {
			photoUrl: string | null
			integrated: boolean
		}
		expect(meMandiri.photoUrl).toBeNull()
		expect(meMandiri.integrated).toBe(false)
	})

	test('sinkronisasi: simulasi menghitung, terapkan menyalin, ulang tidak unduh, hapus di pusat ikut hapus', async () => {
		// Mulai dari tanpa salinan guru supaya simulasi menghitung unduh.
		await pool.query('DELETE FROM user_photos WHERE user_id = ?', [guruId])
		const simulasi = await runSync(pool, config, {
			mode: 'simulasi',
			triggeredBy: null,
			fetchFn: mockFetch,
		})
		expect(simulasi.status).toBe('selesai')
		expect(simulasi.catatan.join(' ')).toContain('Foto profil pusat (simulasi)')
		expect(unduhanFoto).toBe(0)
		expect(await getPhotoMeta(pool, guruId)).toBeNull()

		const terapkan = await runSync(pool, config, {
			mode: 'terapkan',
			triggeredBy: null,
			fetchFn: mockFetch,
		})
		expect(terapkan.status).toBe('selesai')
		expect(terapkan.errors).toEqual([])
		expect(unduhanFoto).toBe(1)
		expect((await getPhotoMeta(pool, guruId))?.source).toBe('pusat')
		// Murid tanpa foto pusat tidak dibuatkan salinan.
		const [murid] = await pool.query<(RowDataPacket & { id: number })[]>(
			"SELECT id FROM users WHERE idp_subject = '601'",
		)
		expect(murid[0]).toBeDefined()
		expect(await getPhotoMeta(pool, murid[0]?.id as number)).toBeNull()

		const ulang = await runSync(pool, config, {
			mode: 'terapkan',
			triggeredBy: null,
			fetchFn: mockFetch,
		})
		expect(ulang.errors).toEqual([])
		expect(unduhanFoto).toBe(1)

		directoryState.guruHasPhoto = false
		directoryState.guruPhotoUpdatedAt = '2026-12-24T01:00:00.000Z'
		const hapus = await runSync(pool, config, {
			mode: 'terapkan',
			triggeredBy: null,
			fetchFn: mockFetch,
		})
		expect(hapus.errors).toEqual([])
		expect(await getPhotoMeta(pool, guruId)).toBeNull()
	})

	test('salinan pusat tersimpan dengan penanda picture_updated_at', async () => {
		await storeCentralPhoto(pool, guruId, WEBP_1PX, {
			centralUpdatedAt: '2026-12-23T01:00:00.000Z',
			pictureRef:
				'https://sso.contoh.test/api/directory/users/501/photo?v=1766509200',
		})
		const meta = await getPhotoMeta(pool, guruId)
		expect(meta?.centralUpdatedAt).toBe('2026-12-23T01:00:00.000Z')
	})
})
