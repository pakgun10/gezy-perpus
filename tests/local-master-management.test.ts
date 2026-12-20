import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { fetchUserApps } from '../src/apps/app-switcher.js'
import type { SessionService } from '../src/auth/sessions.js'
import { loadGezyLoginConfig } from '../src/config.js'
import type { DbPool } from '../src/db/pool.js'
import { createApiApp } from '../src/http/api-routes.js'
import {
	parseSchoolPayload,
	SchoolNameService,
} from '../src/school/school-name.js'
import { createApp } from '../src/server.js'

const SESSION_KEY = randomBytes(32).toString('base64')

function config(secret = 'rahasia') {
	return loadGezyLoginConfig({
		SESSION_KEY,
		GEZYLOGIN_CLIENT_SECRET: secret,
	})
}

interface SettingRow {
	setting_key: string
	setting_value: string
	updated_at: Date
}

function fakePool(cacheRows: SettingRow[] = []): {
	pool: DbPool
	writes: { sql: string; params: unknown[] }[]
} {
	const writes: { sql: string; params: unknown[] }[] = []
	const pool = {
		query: async (sql: string, params: unknown[] = []) => {
			if (sql.includes('FROM app_settings')) return [cacheRows]
			if (sql.includes('FROM users WHERE id = ?')) {
				const id = Number(params[0])
				return [
					[
						{
							id,
							full_name: `Pengguna ${id}`,
							username: `user${id}`,
							central_user_id: id,
							idp_subject: String(id),
							role: id === 1 ? 'admin' : 'guru',
							central_role: id === 1 ? 'admin' : 'guru',
							role_override: 0,
							status: 'active',
						},
					],
				]
			}
			if (sql.startsWith('SELECT')) return [[]]
			writes.push({ sql, params })
			return [{ affectedRows: 1, insertId: 1 }]
		},
	} as unknown as DbPool
	return { pool, writes }
}

function saklarRow(value: string): SettingRow {
	return {
		setting_key: 'local_master_management',
		setting_value: value,
		updated_at: new Date(),
	}
}

describe('saklar kelola lokal baca-saja (0.6.0)', () => {
	test('parsing dua bentuk kontrak; nilai tak dikenal -> null', () => {
		expect(
			parseSchoolPayload({ name: 'SMP Uji', local_master_management: false })
				.localMasterManagement,
		).toBe(false)
		expect(
			parseSchoolPayload({
				school: { name: 'SMP Uji', local_master_management: true },
			}).localMasterManagement,
		).toBe(true)
		expect(
			parseSchoolPayload({ name: 'SMP Uji' }).localMasterManagement,
		).toBeNull()
		expect(
			parseSchoolPayload({ local_master_management: 'false' })
				.localMasterManagement,
		).toBeNull()
	})

	test('belum pernah tahu -> Aktif', async () => {
		const { pool } = fakePool([])
		const service = new SchoolNameService(pool, config(), async () => {
			throw new Error('pusat mati')
		})
		expect((await service.current()).localMasterManagement).toBe(true)
	})

	test('cache false tegas -> baca-saja, persisten sesudah restart', async () => {
		const { pool } = fakePool([saklarRow('false')])
		const service = new SchoolNameService(pool, config(), async () => {
			throw new Error('tidak boleh dipanggil')
		})
		expect((await service.current()).localMasterManagement).toBe(false)
	})

	test('storeProfile menyimpan saklar; tanpa field tidak menimpa', async () => {
		const { pool, writes } = fakePool([])
		const service = new SchoolNameService(pool, config())
		expect(
			await service.storeProfile({
				name: null,
				footerText: null,
				localMasterManagement: false,
			}),
		).toBe(true)
		expect(writes).toHaveLength(1)
		expect(writes[0]?.params).toEqual(['local_master_management', 'false'])
		// Respons tanpa field saklar tidak menulis apa pun.
		expect(
			await service.storeProfile({
				name: null,
				footerText: null,
				localMasterManagement: null,
			}),
		).toBe(false)
		expect(writes).toHaveLength(1)
	})

	test('penyegaran dari pusat: false lalu true lagi', async () => {
		let saklar = false
		const fetchFn = async (url: string) => {
			const body = url.includes('/oauth/token')
				? { access_token: 'token-uji' }
				: { name: 'SMP Uji', local_master_management: saklar }
			return new Response(JSON.stringify(body), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			})
		}
		const { pool, writes } = fakePool([])
		const service = new SchoolNameService(pool, config(), fetchFn)
		expect((await service.refresh()).localMasterManagement).toBe(false)
		saklar = true
		expect((await service.refresh()).localMasterManagement).toBe(true)
		expect(writes.length).toBeGreaterThan(0)
	})

	test('respons apps pengalih membawa saklar', async () => {
		const fetchFn = async (url: string) => {
			const body = url.includes('/oauth/token')
				? { access_token: 'token-uji' }
				: {
						apps: [],
						school: { name: 'SMP Uji', local_master_management: false },
					}
			return new Response(JSON.stringify(body), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			})
		}
		const result = await fetchUserApps(config(), '42', fetchFn)
		expect(result.schoolLocalMasterManagement).toBe(false)
	})

	test('endpoint school melaporkan baca-saja; flag petugas tetap jalan', async () => {
		const { pool, writes } = fakePool([saklarRow('false')])
		const cfg = config()
		const schoolName = new SchoolNameService(pool, cfg, async () => {
			throw new Error('pusat mati')
		})
		const sessions = {
			resolveSession: async (request: Request) => {
				const match = (request.headers.get('cookie') ?? '').match(
					/gezyperpus_session=(\d+)/,
				)
				return match ? { userId: Number(match[1]) } : null
			},
		} as unknown as SessionService
		const apiApp = createApiApp(pool, { sessions, config: cfg, schoolName })
		const app = createApp(pool, undefined, { apiApp })
		const headers = { cookie: 'gezyperpus_session=1' }

		const school = await app.handle(
			new Request('http://localhost/api/v1/school', { headers }),
		)
		expect(school.status).toBe(200)
		const schoolBody = (await school.json()) as {
			localMasterManagement: boolean
		}
		expect(schoolBody.localMasterManagement).toBe(false)

		// Flag petugas murni lokal: tidak ikut terkunci saklar.
		const patch = await app.handle(
			new Request('http://localhost/api/v1/members/3/role', {
				method: 'PATCH',
				headers: { ...headers, 'content-type': 'application/json' },
				body: JSON.stringify({ petugas: true }),
			}),
		)
		expect(patch.status).toBe(200)
		const patchBody = (await patch.json()) as { role: string }
		expect(patchBody.role).toBe('petugas')
		expect(writes.some((w) => w.sql.includes('role_override_role'))).toBe(true)
	})
})
