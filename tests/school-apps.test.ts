import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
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
