// Lepas tautan SSO (0.9.3): Baris Gagal sinkronisasi bentrok
// tautan harus bisa dibetulkan admin dari halaman Anggota —
// endpoint admin-only (tetap boleh saat master baca-saja),
// tombol konfirmasi dua langkah yang klik keduanya bisa
// ditekan, log audit, dan pesan bentrok menyebut baris lokal
// persisnya. Pola GezyDafnil 1.1.3/1.1.4.
import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionService } from '../src/auth/sessions.js'
import { loadGezyLoginConfig } from '../src/config.js'
import type { DbPool } from '../src/db/pool.js'
import type { DirectoryProfile } from '../src/directory/client.js'
import {
	type CentralData,
	type LocalSnapshot,
	type LocalUser,
	planSync,
} from '../src/directory/sync.js'
import { createApiApp } from '../src/http/api-routes.js'
import {
	lepasTautanSso,
	listLepasTautanLog,
} from '../src/local/lepas-tautan.js'
import { SchoolNameService } from '../src/school/school-name.js'
import { createApp, SERVICE_VERSION } from '../src/server.js'

const SESSION_KEY = randomBytes(32).toString('base64')
const root = join(import.meta.dir, '..')

interface FakeUser {
	id: number
	full_name: string
	username: string | null
	role: string
	role_override: number
	role_override_role: string | null
	central_user_id: number | null
	idp_subject: string | null
	central_role: string | null
	status: string
}

function fakeUser(partial: Partial<FakeUser> & { id: number }): FakeUser {
	return {
		full_name: `Pengguna ${partial.id}`,
		username: `user${partial.id}`,
		role: 'guru',
		role_override: 0,
		role_override_role: null,
		central_user_id: null,
		idp_subject: null,
		central_role: null,
		status: 'active',
		...partial,
	}
}

/** Pool palsu: users + app_settings + catatan semua tulisan. */
function fakePool(users: FakeUser[], saklarBacaSaja = false) {
	const writes: { sql: string; params: unknown[] }[] = []
	let logJson: string | null = null
	const pool = {
		query: async (sql: string, params: unknown[] = []) => {
			if (sql.includes('FROM app_settings') && sql.includes('setting_key IN')) {
				return [
					saklarBacaSaja
						? [
								{
									setting_key: 'local_master_management',
									setting_value: 'false',
									updated_at: new Date(),
								},
							]
						: [],
				]
			}
			if (sql.includes('SELECT setting_value FROM app_settings')) {
				return [logJson === null ? [] : [{ setting_value: logJson }]]
			}
			if (sql.includes('COUNT(*) AS total') && sql.includes('FROM users u')) {
				return [[{ total: users.length }]]
			}
			if (sql.includes('FROM users u')) {
				return [
					users.map((u) => ({
						...u,
						phone: null,
						email: null,
						has_local_password: 0,
						class_id: null,
						class_name: null,
					})),
				]
			}
			if (sql.includes('FROM users WHERE id = ?')) {
				const row = users.find((u) => u.id === Number(params[0]))
				return [row === undefined ? [] : [row]]
			}
			if (sql.startsWith('SELECT')) return [[]]
			writes.push({ sql, params })
			if (sql.includes('INSERT INTO app_settings')) {
				logJson = String(params[1])
			}
			return [{ affectedRows: 1, insertId: 1 }]
		},
	} as unknown as DbPool
	return { pool, writes, logJson: () => logJson }
}

const actor = { id: 1, fullName: 'Admin Satu', username: 'admin1' }

describe('lepasTautanSso (0.9.3)', () => {
	test('melepas central+subject+central_role, cabut sesi, catat log, pin petugas berlaku lagi', async () => {
		const { pool, writes, logJson } = fakePool([
			fakeUser({
				id: 7,
				full_name: 'Guru Salah Taut',
				username: '197510102006041007',
				role: 'admin',
				role_override: 1,
				role_override_role: 'petugas',
				central_user_id: 999,
				idp_subject: '999',
				central_role: 'admin',
			}),
		])
		const hasil = await lepasTautanSso(pool, actor, 7)
		expect(hasil.centralUserIdLama).toBe(999)
		expect(hasil.pesan).toContain('akun pusat #999')
		expect(hasil.pesan).toContain('Terapkan Sinkronisasi')

		const update = writes.find((w) => w.sql.includes('UPDATE users'))
		expect(update?.sql).toContain('central_user_id = NULL')
		expect(update?.sql).toContain('idp_subject = NULL')
		expect(update?.sql).toContain('central_role = NULL')
		// Pin petugas menggantikan admin titipan; penjaga tautan lama.
		expect(update?.params).toEqual(['petugas', 7, 999, '999'])
		expect(
			writes.some(
				(w) =>
					w.sql.includes('DELETE FROM sessions WHERE user_id = ?') &&
					w.params[0] === 7,
			),
		).toBe(true)

		const entries = JSON.parse(logJson() ?? '[]') as Record<string, unknown>[]
		expect(entries).toHaveLength(1)
		expect(entries[0]).toMatchObject({
			actorId: 1,
			actorName: 'Admin Satu',
			userId: 7,
			username: '197510102006041007',
			centralUserId: 999,
			roleBefore: 'admin',
			roleAfter: 'petugas',
		})
		expect(await listLepasTautanLog(pool)).toHaveLength(1)
	})

	test('tidak tertaut 409, tidak ditemukan 404, akun sendiri 409', async () => {
		const { pool, writes } = fakePool([fakeUser({ id: 7, username: 'lokal7' })])
		await expect(lepasTautanSso(pool, actor, 7)).rejects.toMatchObject({
			status: 409,
		})
		await expect(lepasTautanSso(pool, actor, 404)).rejects.toMatchObject({
			status: 404,
		})
		await expect(lepasTautanSso(pool, actor, 1)).rejects.toMatchObject({
			status: 409,
		})
		expect(writes).toEqual([])
	})
})

describe('endpoint lepas tautan', () => {
	function buildApp(saklarBacaSaja: boolean) {
		const users = [
			fakeUser({ id: 1, role: 'admin', username: 'admin1' }),
			fakeUser({ id: 2, role: 'guru', username: 'guru2' }),
			fakeUser({
				id: 7,
				full_name: 'Guru Salah Taut',
				username: '197510102006041007',
				central_user_id: 999,
				idp_subject: '999',
				central_role: 'guru',
			}),
		]
		const { pool, writes } = fakePool(users, saklarBacaSaja)
		const config = loadGezyLoginConfig({
			SESSION_KEY,
			GEZYLOGIN_CLIENT_SECRET: 'rahasia',
		})
		const schoolName = new SchoolNameService(pool, config, async () => {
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
		const apiApp = createApiApp(pool, { sessions, config, schoolName })
		return { app: createApp(pool, undefined, { apiApp }), writes }
	}

	test('admin boleh walau master baca-saja; guru ditolak 403', async () => {
		const { app, writes } = buildApp(true)
		const guru = await app.handle(
			new Request('http://localhost/api/v1/admin/members/7/lepas-tautan', {
				method: 'POST',
				headers: { cookie: 'gezyperpus_session=2' },
			}),
		)
		expect(guru.status).toBe(403)

		const admin = await app.handle(
			new Request('http://localhost/api/v1/admin/members/7/lepas-tautan', {
				method: 'POST',
				headers: { cookie: 'gezyperpus_session=1' },
			}),
		)
		expect(admin.status).toBe(200)
		const body = (await admin.json()) as { pesan: string }
		expect(body.pesan).toContain('akun pusat #999')
		expect(writes.some((w) => w.sql.includes('central_user_id = NULL'))).toBe(
			true,
		)

		const log = await app.handle(
			new Request('http://localhost/api/v1/admin/lepas-tautan-log', {
				headers: { cookie: 'gezyperpus_session=1' },
			}),
		)
		expect(log.status).toBe(200)
		const logBody = (await log.json()) as { entries: unknown[] }
		expect(logBody.entries).toHaveLength(1)
	})

	test('daftar anggota: akun pusat hanya terlihat admin', async () => {
		const { app } = buildApp(false)
		for (const [cookie, terlihat] of [
			['gezyperpus_session=1', true],
			['gezyperpus_session=2', false],
		] as const) {
			const res = await app.handle(
				new Request('http://localhost/api/v1/members', {
					headers: { cookie },
				}),
			)
			expect(res.status).toBe(200)
			const body = (await res.json()) as {
				members: {
					id: number
					central: boolean
					centralUserId: number | null
				}[]
			}
			const guru = body.members.find((m) => m.id === 7)
			expect(guru?.central).toBe(true)
			expect(guru?.centralUserId).toBe(terlihat ? 999 : null)
		}
	})
})

describe('tombol Lepas tautan di Anggota', () => {
	const html = readFileSync(join(root, 'index.html'), 'utf8')

	test('badge akun pusat + tombol hanya untuk anggota tertaut, versi 0.10.0', () => {
		expect(SERVICE_VERSION).toBe('0.10.0')
		expect(html).toContain('Versi 0.10.0')
		expect(html).toContain('tertaut pusat (akun pusat #')
		expect(html).toContain('data-lepas-tautan')
		expect(html).toContain('Lepas tautan</button>')
		expect(html).toContain('Log lepas tautan SSO')
	})

	test('konfirmasi dua langkah: klik pertama mempersenjatai, klik kedua melepas', async () => {
		const m = html.match(/async function lepasTautanAnggota[\s\S]*?\n}\n/)
		expect(m).not.toBeNull()
		const panggilan: string[] = []
		const api = async (url: string) => {
			panggilan.push(url)
			return { pesan: 'dilepas' }
		}
		const loadMembers = async () => {}
		const renderLepasTautanLog = () => {}
		const documentStub = { getElementById: () => ({ textContent: '' }) }
		const fn = new Function(
			'api',
			'loadMembers',
			'renderLepasTautanLog',
			'document',
			`${m?.[0]}; return lepasTautanAnggota;`,
		)(api, loadMembers, renderLepasTautanLog, documentStub) as (
			btn: unknown,
			member: unknown,
		) => Promise<void>
		const btn = {
			dataset: {} as Record<string, string>,
			textContent: 'Lepas tautan',
			disabled: false,
			isConnected: true,
		}
		const member = { id: 7, fullName: 'Guru Salah Taut' }
		await fn(btn, member)
		expect(panggilan).toEqual([])
		expect(btn.disabled).toBe(false) // klik kedua harus bisa ditekan
		expect(btn.textContent).toContain('Klik lagi')
		await fn(btn, member)
		expect(panggilan).toEqual(['/api/v1/admin/members/7/lepas-tautan'])
	})
})

describe('Baris Gagal bentrok tautan menyebut baris lokal persisnya', () => {
	function profile(
		sub: string,
		name: string,
		username: string,
		extra: Partial<DirectoryProfile> = {},
	): DirectoryProfile {
		return {
			sub,
			name,
			username,
			roles: ['guru'],
			status: 'aktif',
			school: 'SMP Negeri 1 Punggur',
			identities: [],
			parents: [],
			...extra,
		}
	}

	function snapshot(users: LocalUser[]): LocalSnapshot {
		return { users, years: [], terms: [], classes: [], enrollments: [] }
	}

	function central(staff: DirectoryProfile): CentralData {
		return {
			period: {
				id: 3,
				academicYear: '2026/2027',
				semester: 'Ganjil',
				startsOn: null,
				endsOn: null,
			},
			classes: [],
			staffProfiles: new Map([[staff.sub, staff]]),
			enrollmentByStudent: new Map(),
			closedEnrollments: [],
			studentProfiles: new Map(),
			fetchErrors: [],
			ortuCount: 0,
		}
	}

	const barisLokal: LocalUser = {
		id: 7,
		idpSubject: '999',
		centralUserId: 999,
		fullName: 'Gunanto Lokal',
		username: '197510102006041007',
		email: null,
		phone: null,
		school: null,
		role: 'guru',
		centralRole: 'guru',
		roleOverride: false,
		roleOverrideRole: null,
		status: 'active',
	}

	test('cocok lewat username pusat yang sama dengan username lokal', () => {
		const plan = planSync(
			snapshot([barisLokal]),
			central(profile('100', 'Gunanto', '197510102006041007')),
		)
		expect(plan.counts.guru?.gagal).toBe(1)
		expect(plan.actions.some((a) => a.kind === 'insert-user')).toBe(false)
		const pesan = plan.errors[0]?.pesan ?? ''
		expect(pesan).toContain('baris lokal username "197510102006041007"')
		expect(pesan).toContain('Gunanto Lokal')
		expect(pesan).toContain('akun pusat #999')
		expect(pesan).toContain('cocok lewat username pusat 197510102006041007')
		expect(pesan).toContain('Lepas tautan')
	})

	test('cocok lewat NIS pusat yang berbeda dari username pusat', () => {
		const plan = planSync(
			snapshot([{ ...barisLokal, username: '0012345', role: 'guru' }]),
			central(
				profile('100', 'Guru Pusat', 'guru.pusat', {
					identities: [{ type: 'NIS', value: '0012345' }],
				}),
			),
		)
		expect(plan.counts.guru?.gagal).toBe(1)
		const pesan = plan.errors[0]?.pesan ?? ''
		expect(pesan).toContain('baris lokal username "0012345"')
		expect(pesan).toContain('akun pusat #999')
		expect(pesan).toContain('cocok lewat NIS pusat 0012345')
	})

	test('sesudah tautan dilepas, sinkronisasi menautkan baris yang sama', () => {
		const plan = planSync(
			snapshot([
				{
					...barisLokal,
					centralUserId: null,
					idpSubject: '',
					centralRole: null,
				},
			]),
			central(profile('100', 'Gunanto', '197510102006041007')),
		)
		expect(plan.errors).toEqual([])
		const update = plan.actions.find((a) => a.kind === 'update-user')
		expect(update?.kind === 'update-user' && update.id).toBe(7)
		expect(update?.kind === 'update-user' && update.user.centralUserId).toBe(
			100,
		)
	})
})
