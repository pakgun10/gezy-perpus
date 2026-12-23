import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
	AppsCache,
	centralSubOf,
	fetchUserApps,
	parseAppsPayload,
} from '../src/apps/app-switcher.js'
import { loadGezyLoginConfig } from '../src/config.js'
import type { DbPool } from '../src/db/pool.js'
import {
	DEFAULT_FOOTER_TEXT,
	DEFAULT_SCHOOL_NAME,
	parseSchoolPayload,
	SchoolNameService,
} from '../src/school/school-name.js'

const SESSION_KEY = randomBytes(32).toString('base64')

function config(secret: string) {
	return loadGezyLoginConfig({
		SESSION_KEY,
		GEZYLOGIN_CLIENT_SECRET: secret,
	})
}

function fakePool(cacheRows: unknown[] = []): {
	pool: DbPool
	writes: { sql: string; params: unknown[] }[]
} {
	const writes: { sql: string; params: unknown[] }[] = []
	const pool = {
		query: async (sql: string, params: unknown[] = []) => {
			if (sql.startsWith('SELECT')) return [cacheRows]
			writes.push({ sql, params })
			return [{ affectedRows: 1 }]
		},
	} as unknown as DbPool
	return { pool, writes }
}

describe('nama sekolah pusat', () => {
	test('parsing kedua bentuk respons', () => {
		expect(
			parseSchoolPayload({ name: 'SMP Uji', footer_text: 'Footer Uji' }),
		).toEqual({
			name: 'SMP Uji',
			footerText: 'Footer Uji',
			localMasterManagement: null,
		})
		expect(
			parseSchoolPayload({
				school: { name: 'SMP Uji', footer_text: 'Footer Uji' },
			}),
		).toEqual({
			name: 'SMP Uji',
			footerText: 'Footer Uji',
			localMasterManagement: null,
		})
		expect(parseSchoolPayload({ name: '  ' })).toEqual({
			name: null,
			footerText: null,
			localMasterManagement: null,
		})
		expect(parseSchoolPayload('asing')).toEqual({
			name: null,
			footerText: null,
			localMasterManagement: null,
		})
	})

	test('belum pernah berhasil + pusat gagal -> bawaan, tidak kosong', async () => {
		const { pool } = fakePool([])
		const service = new SchoolNameService(pool, config('rahasia'), async () => {
			throw new Error('pusat mati')
		})
		const result = await service.current()
		expect(result).toEqual({
			name: DEFAULT_SCHOOL_NAME,
			footerText: DEFAULT_FOOTER_TEXT,
			localMasterManagement: true,
			source: 'default',
		})
	})

	test('cache segar dipakai tanpa bertanya ke pusat', async () => {
		const now = new Date()
		const { pool } = fakePool([
			{
				setting_key: 'school_name',
				setting_value: 'SMP Cache',
				updated_at: now,
			},
			{
				setting_key: 'school_footer_text',
				setting_value: 'Footer Cache',
				updated_at: now,
			},
		])
		const service = new SchoolNameService(pool, config('rahasia'), async () => {
			throw new Error('tidak boleh dipanggil')
		})
		expect(await service.current()).toEqual({
			name: 'SMP Cache',
			footerText: 'Footer Cache',
			localMasterManagement: true,
			source: 'cache',
		})
	})

	test('profil kosong tidak menimpa cache', async () => {
		const { pool, writes } = fakePool([])
		const service = new SchoolNameService(pool, config('rahasia'))
		expect(
			await service.storeProfile({
				name: null,
				footerText: null,
				localMasterManagement: null,
			}),
		).toBe(false)
		expect(writes).toHaveLength(0)
		expect(
			await service.storeProfile({
				name: 'SMP Baru',
				footerText: null,
				localMasterManagement: null,
			}),
		).toBe(true)
		expect(writes).toHaveLength(1)
	})
})

describe('pengalih aplikasi', () => {
	test('parsing: perpus ditandai current, item asing dibuang, urut sort_order', () => {
		const apps = parseAppsPayload(
			{
				apps: [
					{
						client_id: 'kbm',
						name: 'LMS',
						href: 'https://kbm.pakgun.web.id/auth/sso/start',
						sort_order: 2,
						sso_ready: true,
					},
					{
						client_id: 'perpus',
						name: 'PERPUS',
						href: 'https://perpus.pakgun.web.id/auth/sso/start',
						sort_order: 1,
						sso_ready: 1,
					},
					{ client_id: 'jahat', name: 'Jahat', href: 'javascript:alert(1)' },
					{ client_id: 'perpus', name: 'Duplikat', href: 'https://x.id' },
				],
			},
			'perpus',
		)
		expect(apps.map((a) => a.clientId)).toEqual(['perpus', 'kbm'])
		expect(apps[0]?.current).toBe(true)
		expect(apps[1]?.current).toBe(false)
	})

	test('sub pusat: central_user_id dulu, local: tidak punya sub', () => {
		expect(centralSubOf({ centralUserId: 42, idpSubject: '42' })).toBe('42')
		expect(centralSubOf({ centralUserId: null, idpSubject: '7' })).toBe('7')
		expect(
			centralSubOf({ centralUserId: null, idpSubject: 'local:admin' }),
		).toBeNull()
	})

	test('tanpa secret / tanpa sub -> fallback Portal saja', async () => {
		const noSecret = await fetchUserApps(config(''), '42', async () => {
			throw new Error('tidak boleh dipanggil')
		})
		expect(noSecret.source).toBe('fallback')
		expect(noSecret.apps).toEqual([])
		expect(noSecret.portal).toBe('https://sso.pakgun.web.id/portal')
		const noSub = await fetchUserApps(config('rahasia'), null)
		expect(noSub.source).toBe('fallback')
	})

	test('dari Directory + cache 60 detik per pengguna', async () => {
		let calls = 0
		const fetchFn = async (url: string) => {
			calls++
			const body = url.includes('/oauth/token')
				? { access_token: 'token-uji' }
				: {
						apps: [
							{
								client_id: 'perpus',
								name: 'PERPUS',
								href: 'https://perpus.pakgun.web.id/auth/sso/start',
								sort_order: 1,
								sso_ready: true,
							},
						],
						school: { name: 'SMP Uji', footer_text: 'Footer Uji' },
					}
			return new Response(JSON.stringify(body), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			})
		}
		const cache = new AppsCache()
		const first = await fetchUserApps(config('rahasia'), '42', fetchFn, cache)
		expect(first.source).toBe('directory')
		expect(first.apps[0]?.current).toBe(true)
		expect(first.schoolName).toBe('SMP Uji')
		const second = await fetchUserApps(config('rahasia'), '42', fetchFn, cache)
		expect(second.source).toBe('directory')
		expect(calls).toBe(2)
	})
})

describe('pengalih aplikasi: panel model GezyCBT (0.9.7)', () => {
	const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')

	test('tombol grid SVG 44px sebelum tema, aria lengkap', () => {
		expect(html).toContain('id="apps-btn"')
		expect(html).toContain('aria-controls="apps-panel"')
		expect(html).toContain(
			'<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/>',
		)
		expect(html).toMatch(/#apps-btn\{width:44px;height:44px/)
		expect(html.indexOf('id="apps-btn"')).toBeLessThan(
			html.indexOf('id="theme-btn"'),
		)
	})

	test('panel kisi 3 kolom, nama sekolah, Di sini, Portal berikon rumah', () => {
		expect(html).toContain('class="app-switcher-panel"')
		expect(html).toContain('role="menu" aria-label="Aplikasi Gezy"')
		expect(html).toMatch(
			/\.app-switcher-grid\{display:grid;grid-template-columns:repeat\(3,1fr\);gap:6px\}/,
		)
		expect(html).toContain('app-switcher-school')
		expect(html).toContain('Memuat aplikasi…')
		expect(html).toContain(
			'app-switcher-tile app-switcher-current" aria-current="page" title="Sedang dibuka"',
		)
		expect(html).toContain('<span class="app-switcher-here">Di sini</span>')
		expect(html).toContain('class="app-switcher-portal"')
		expect(html).toContain('<span>Portal GezyLogin</span>')
		// Bentuk lama daftar vertikal + badge Sekarang/login lama hilang.
		expect(html).not.toContain('app-current')
		expect(html).not.toContain('>Sekarang<')
		expect(html).not.toContain('login lama')
		expect(html).toContain('Versi 0.10.0')
		// Tombol tema ikon tunggal 🌙/☀️ (bukan kata/dropdown/glyph ◐).
		expect(html).toContain('id="theme-btn"')
		expect(html).toContain("dark ? '☀️' : '🌙'")
		expect(html).toContain('Ganti ke tema gelap')
		expect(html).not.toContain('◐')
	})
})
