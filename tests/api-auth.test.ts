import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import type { Role } from '../src/auth/gezylogin.js'
import type { SessionService } from '../src/auth/sessions.js'
import { loadGezyLoginConfig } from '../src/config.js'
import type { DbPool } from '../src/db/pool.js'
import { createApiApp } from '../src/http/api-routes.js'
import { SchoolNameService } from '../src/school/school-name.js'
import { createApp } from '../src/server.js'

const SESSION_KEY = randomBytes(32).toString('base64')

interface FakeUser {
	id: number
	role: Role
	central_role: string | null
	role_override: number
	status: string
}

const USERS: Record<number, FakeUser> = {
	1: {
		id: 1,
		role: 'admin',
		central_role: 'admin',
		role_override: 0,
		status: 'active',
	},
	2: {
		id: 2,
		role: 'petugas',
		central_role: 'guru',
		role_override: 1,
		status: 'active',
	},
	3: {
		id: 3,
		role: 'guru',
		central_role: 'guru',
		role_override: 0,
		status: 'active',
	},
	4: {
		id: 4,
		role: 'murid',
		central_role: 'murid',
		role_override: 0,
		status: 'active',
	},
}

function fakePool(): { pool: DbPool; writes: string[]; queries: string[] } {
	const writes: string[] = []
	const queries: string[] = []
	const pool = {
		query: async (sql: string, params: unknown[] = []) => {
			queries.push(sql)
			if (sql.includes('FROM users WHERE id = ?')) {
				const user = USERS[Number(params[0])]
				if (user === undefined) return [[]]
				return [
					[
						{
							...user,
							full_name: `Pengguna ${user.id}`,
							username: `user${user.id}`,
							central_user_id: user.id,
							idp_subject: String(user.id),
						},
					],
				]
			}
			if (sql.includes('GROUP BY role')) {
				return [
					[
						{ role: 'murid', total: 10 },
						{ role: 'guru', total: 2 },
					],
				]
			}
			if (sql.includes('COUNT(*) AS total FROM classes')) {
				return [[{ total: 3 }]]
			}
			if (sql.includes('FROM terms ORDER BY id DESC')) {
				return [[{ name: 'Ganjil-2026/2027' }]]
			}
			if (sql.includes('COUNT(*) AS total FROM enrollments')) {
				return [[{ total: 10 }]]
			}
			if (sql.includes('COUNT(*) AS total FROM users')) {
				return [[{ total: 1 }]]
			}
			if (sql.includes('FROM classes c')) return [[]]
			if (sql.includes('FROM users u')) {
				return [
					[
						{
							id: 3,
							full_name: 'Pengguna 3',
							username: 'user3',
							phone: null,
							role: 'guru',
							central_role: 'guru',
							role_override: 0,
							status: 'active',
							class_id: null,
							class_name: null,
						},
					],
				]
			}
			if (sql.startsWith('SELECT')) return [[]]
			writes.push(sql)
			return [{ affectedRows: 1, insertId: 1 }]
		},
	} as unknown as DbPool
	return { pool, writes, queries }
}

const fakeSessions = {
	resolveSession: async (request: Request) => {
		const cookie = request.headers.get('cookie') ?? ''
		const match = cookie.match(/gezyperpus_session=(\d+)/)
		return match ? { userId: Number(match[1]) } : null
	},
} as unknown as SessionService

function makeApp(secret = '') {
	const { pool, writes, queries } = fakePool()
	const config = loadGezyLoginConfig({
		SESSION_KEY,
		GEZYLOGIN_CLIENT_SECRET: secret,
	})
	const schoolName = new SchoolNameService(pool, config, async () => {
		throw new Error('pusat mati')
	})
	const apiApp = createApiApp(pool, {
		sessions: fakeSessions,
		config,
		schoolName,
	})
	return { app: createApp(pool, undefined, { apiApp }), writes, queries }
}

function req(path: string, userId?: number, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers)
	if (userId !== undefined) {
		headers.set('cookie', `gezyperpus_session=${userId}`)
	}
	return new Request(`http://localhost${path}`, { ...init, headers })
}

describe('otorisasi /api/v1', () => {
	test('tanpa sesi semua rute 401', async () => {
		const { app } = makeApp()
		for (const path of [
			'/api/v1/school',
			'/api/v1/apps',
			'/api/v1/dashboard',
			'/api/v1/members',
			'/api/v1/classes',
			'/api/v1/admin/sync',
		]) {
			const res = await app.handle(req(path))
			expect(res.status).toBe(401)
		}
	})

	test('murid tidak bisa membaca anggota/kelas/sinkronisasi (403)', async () => {
		const { app } = makeApp()
		for (const path of [
			'/api/v1/members',
			'/api/v1/classes',
			'/api/v1/admin/sync',
		]) {
			const res = await app.handle(req(path, 4))
			expect(res.status).toBe(403)
		}
		const dashboard = await app.handle(req('/api/v1/dashboard', 4))
		expect(dashboard.status).toBe(200)
		const body = (await dashboard.json()) as {
			members: Record<string, number>
			classes: number
			termName: string | null
		}
		expect(body.members.murid).toBe(10)
		expect(body.classes).toBe(3)
		// Label periode aktif untuk hitungan beranda (0.9.5).
		expect(body.termName).toBe('Ganjil-2026/2027')
	})

	test('hitungan beranda hanya aktif periode berjalan (0.9.5)', async () => {
		const { app, queries } = makeApp()
		const res = await app.handle(req('/api/v1/dashboard', 1))
		expect(res.status).toBe(200)
		const sql = queries.join('\n')
		// Anggota nonaktif tidak dihitung.
		expect(sql).toContain("FROM users WHERE status = 'active' GROUP BY role")
		// Kelas & enrolmen hanya term terakhir (periode aktif),
		// enrolmen hanya yang masih aktif — baris lama tidak ikut.
		expect(sql).toContain('FROM classes')
		expect(sql).toContain('term_id = (SELECT MAX(id) FROM terms)')
		expect(sql).toContain(
			"FROM enrollments WHERE status = 'active' AND term_id = (SELECT MAX(id) FROM terms)",
		)
		// Sirkulasi hanya pinjaman aktif.
		expect(sql).toContain('FROM loans')
		expect(sql).toContain("status = 'aktif'")
	})

	test('guru dan petugas bisa membaca anggota', async () => {
		const { app } = makeApp()
		for (const userId of [2, 3]) {
			const res = await app.handle(req('/api/v1/members', userId))
			expect(res.status).toBe(200)
			const body = (await res.json()) as { total: number }
			expect(body.total).toBe(1)
		}
	})

	test('sinkronisasi khusus admin; belum dikonfigurasi -> 409 + petunjuk', async () => {
		const { app } = makeApp()
		const guru = await app.handle(
			req('/api/v1/admin/sync/simulasi', 3, { method: 'POST' }),
		)
		expect(guru.status).toBe(403)
		const admin = await app.handle(
			req('/api/v1/admin/sync/simulasi', 1, { method: 'POST' }),
		)
		expect(admin.status).toBe(409)
		const body = (await admin.json()) as {
			error: { code: string; message: string }
		}
		expect(body.error.code).toBe('SYNC_NOT_CONFIGURED')
		expect(body.error.message).toContain('Jangan membalik')
		const status = await app.handle(req('/api/v1/admin/sync', 1))
		expect(status.status).toBe(200)
		const statusBody = (await status.json()) as { configured: boolean }
		expect(statusBody.configured).toBe(false)
	})

	test('ubah peran petugas khusus admin', async () => {
		const { app, writes } = makeApp()
		const patch = (userId: number, target: number, petugas: boolean) =>
			app.handle(
				req(`/api/v1/members/${target}/role`, userId, {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ petugas }),
				}),
			)
		expect((await patch(3, 3, true)).status).toBe(403)
		const set = await patch(1, 3, true)
		expect(set.status).toBe(200)
		expect(writes.some((q) => q.includes('role_override_role'))).toBe(true)
		// Melepas override petugas kembali ke peran pusat guru.
		const release = await patch(1, 2, false)
		expect(release.status).toBe(200)
		const releaseBody = (await release.json()) as { role: string }
		expect(releaseBody.role).toBe('guru')
		// Flag petugas melekat pada orang (0.8.0): admin pun boleh
		// dipasangi flag, peran tampil tetap admin.
		const flagAdmin = await patch(1, 1, true)
		expect(flagAdmin.status).toBe(200)
		const flagAdminBody = (await flagAdmin.json()) as {
			role: string
			roleOverride: boolean
		}
		expect(flagAdminBody.role).toBe('admin')
		expect(flagAdminBody.roleOverride).toBe(true)
	})

	test('sekolah fallback bawaan dan apps fallback Portal saat secret kosong', async () => {
		const { app } = makeApp()
		const school = await app.handle(req('/api/v1/school', 4))
		expect(school.status).toBe(200)
		const schoolBody = (await school.json()) as { name: string; source: string }
		expect(schoolBody.name).toBe('SMPN 1 Punggur')
		expect(schoolBody.source).toBe('default')
		const apps = await app.handle(req('/api/v1/apps', 4))
		const appsBody = (await apps.json()) as {
			source: string
			portal: string
			apps: unknown[]
		}
		expect(appsBody.source).toBe('fallback')
		expect(appsBody.portal).toBe('https://sso.pakgun.web.id/portal')
		expect(appsBody.apps).toEqual([])
	})
})
