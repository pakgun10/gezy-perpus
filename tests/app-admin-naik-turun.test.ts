import { describe, expect, test } from 'bun:test'
import { effectiveLocalRole, mapGezyLoginRoles } from '../src/auth/gezylogin.js'
import type { DirectoryProfile } from '../src/directory/client.js'
import {
	type CentralData,
	type LocalSnapshot,
	type LocalUser,
	planSync,
} from '../src/directory/sync.js'

function profile(
	sub: string,
	name: string,
	username: string,
	roles: string[],
): DirectoryProfile {
	return {
		sub,
		name,
		username,
		roles,
		status: 'aktif',
		school: 'SMP Negeri 1 Punggur',
		identities: [],
		parents: [],
	}
}

function localUser(partial: Partial<LocalUser> & { id: number }): LocalUser {
	return {
		idpSubject: String(partial.id),
		centralUserId: null,
		fullName: 'Pengguna',
		username: null,
		email: null,
		phone: null,
		school: 'SMP Negeri 1 Punggur',
		role: 'guru',
		centralRole: null,
		roleOverride: false,
		status: 'active',
		...partial,
		roleOverrideRole: partial.roleOverrideRole ?? null,
	}
}

function centralWithStaff(staff: DirectoryProfile[]): CentralData {
	return {
		period: {
			id: 3,
			academicYear: '2026/2027',
			semester: 'Ganjil',
			startsOn: null,
			endsOn: null,
		},
		classes: [],
		staffProfiles: new Map(staff.map((p) => [p.sub, p])),
		enrollmentByStudent: new Map(),
		closedEnrollments: [],
		studentProfiles: new Map(),
		fetchErrors: [],
		ortuCount: 0,
	}
}

function snapshotWith(users: LocalUser[]): LocalSnapshot {
	return { users, years: [], terms: [], classes: [], enrollments: [] }
}

function updateUserAction(plan: ReturnType<typeof planSync>, id: number) {
	return plan.actions.find((a) => a.kind === 'update-user' && a.id === id)
}

describe('pemeta peran toleran app_admin (0.8.0)', () => {
	test('app_admin berlingkup tiba sebagai admin efektif', () => {
		expect(mapGezyLoginRoles(['guru', 'app_admin', 'admin'])).toBe('admin')
	})
	test('app_admin tanpa lingkup tidak memberi peran, guru tetap guru', () => {
		expect(mapGezyLoginRoles(['guru', 'app_admin'])).toBe('guru')
	})
	test('kepala_sekolah/pengawas memetakan ke guru (0.9.6)', () => {
		expect(mapGezyLoginRoles(['guru', 'kepala_sekolah'])).toBe('guru')
		expect(mapGezyLoginRoles(['guru', 'pengawas'])).toBe('guru')
		// Berdiri sendiri pun masuk sebagai guru (keputusan Pak Gun
		// 23 Des 2026) — sebelumnya ditolak "no known role".
		expect(mapGezyLoginRoles(['kepala_sekolah'])).toBe('guru')
		expect(mapGezyLoginRoles(['pengawas'])).toBe('guru')
	})
	test('peran tak dikenal tetap menolak', () => {
		expect(() => mapGezyLoginRoles(['guru', 'peran-aneh'])).toThrow()
		expect(() => mapGezyLoginRoles(['app_admin'])).toThrow()
	})
	test('effectiveLocalRole: admin pusat menang, pin lokal kembali', () => {
		expect(effectiveLocalRole('admin', true, 'petugas', 'petugas')).toBe(
			'admin',
		)
		expect(effectiveLocalRole('guru', true, 'petugas', 'admin')).toBe('petugas')
		expect(effectiveLocalRole('guru', false, null, 'admin')).toBe('guru')
		expect(effectiveLocalRole('murid', true, 'petugas', 'admin')).toBe(
			'petugas',
		)
	})
})

describe('sinkronisasi naik/turun app_admin (0.8.0)', () => {
	test('guru naik admin saat berlingkup, flag petugas utuh', () => {
		const snapshot = snapshotWith([
			localUser({ id: 1, username: 'adminlokal', role: 'admin' }),
			localUser({
				id: 2,
				idpSubject: '100',
				centralUserId: 100,
				fullName: 'Guru Petugas',
				username: 'guru1',
				role: 'petugas',
				centralRole: 'guru',
				roleOverride: true,
				roleOverrideRole: 'petugas',
			}),
		])
		const plan = planSync(
			snapshot,
			centralWithStaff([
				profile('100', 'Guru Petugas', 'guru1', ['guru', 'app_admin', 'admin']),
			]),
		)
		const upd = updateUserAction(plan, 2)
		expect(upd?.kind === 'update-user' && upd.user.role).toBe('admin')
		expect(upd?.kind === 'update-user' && upd.user.roleOverride).toBe(true)
		expect(upd?.kind === 'update-user' && upd.user.roleOverrideRole).toBe(
			'petugas',
		)
		expect(plan.actions.some((a) => a.kind === 'revoke-sessions')).toBe(false)
	})

	test('lingkup dicabut: turun kembali petugas + sesi dicabut', () => {
		const snapshot = snapshotWith([
			localUser({ id: 1, username: 'adminlokal', role: 'admin' }),
			localUser({
				id: 2,
				idpSubject: '100',
				centralUserId: 100,
				fullName: 'Guru Petugas',
				username: 'guru1',
				role: 'admin',
				centralRole: 'admin',
				roleOverride: true,
				roleOverrideRole: 'petugas',
			}),
		])
		const plan = planSync(
			snapshot,
			centralWithStaff([
				profile('100', 'Guru Petugas', 'guru1', ['guru', 'app_admin']),
			]),
		)
		const upd = updateUserAction(plan, 2)
		expect(upd?.kind === 'update-user' && upd.user.role).toBe('petugas')
		expect(
			plan.actions.some((a) => a.kind === 'revoke-sessions' && a.id === 2),
		).toBe(true)
	})

	test('guru tanpa flag naik lalu turun ke guru', () => {
		const naik = planSync(
			snapshotWith([
				localUser({ id: 1, username: 'adminlokal', role: 'admin' }),
				localUser({
					id: 2,
					idpSubject: '100',
					centralUserId: 100,
					username: 'guru1',
					role: 'guru',
					centralRole: 'guru',
				}),
			]),
			centralWithStaff([
				profile('100', 'Guru', 'guru1', ['guru', 'app_admin', 'admin']),
			]),
		)
		const updNaik = updateUserAction(naik, 2)
		expect(updNaik?.kind === 'update-user' && updNaik.user.role).toBe('admin')

		const turun = planSync(
			snapshotWith([
				localUser({ id: 1, username: 'adminlokal', role: 'admin' }),
				localUser({
					id: 2,
					idpSubject: '100',
					centralUserId: 100,
					username: 'guru1',
					role: 'admin',
					centralRole: 'admin',
				}),
			]),
			centralWithStaff([profile('100', 'Guru', 'guru1', ['guru'])]),
		)
		const updTurun = updateUserAction(turun, 2)
		expect(updTurun?.kind === 'update-user' && updTurun.user.role).toBe('guru')
		expect(
			turun.actions.some((a) => a.kind === 'revoke-sessions' && a.id === 2),
		).toBe(true)
	})

	test('admin aktif terakhir tidak diturunkan sinkronisasi', () => {
		const plan = planSync(
			snapshotWith([
				localUser({
					id: 2,
					idpSubject: '100',
					centralUserId: 100,
					username: 'guru1',
					role: 'admin',
					centralRole: 'admin',
				}),
			]),
			centralWithStaff([profile('100', 'Guru', 'guru1', ['guru'])]),
		)
		const upd = updateUserAction(plan, 2)
		// Tetap admin (centralRole tercatat guru), sesi tidak dicabut.
		if (upd?.kind === 'update-user') expect(upd.user.role).toBe('admin')
		expect(plan.actions.some((a) => a.kind === 'revoke-sessions')).toBe(false)
		expect(plan.catatan.join(' ')).toContain('admin aktif terakhir')
	})

	test('admin lokal murni tidak disentuh sinkronisasi', () => {
		const plan = planSync(
			snapshotWith([
				localUser({
					id: 1,
					idpSubject: 'local:admin',
					username: 'admin',
					role: 'admin',
					roleOverride: true,
					roleOverrideRole: 'admin',
				}),
			]),
			centralWithStaff([
				profile('100', 'Guru', 'guru1', ['guru', 'app_admin', 'admin']),
			]),
		)
		expect(
			plan.actions.some(
				(a) =>
					(a.kind === 'update-user' || a.kind === 'deactivate-user') &&
					a.id === 1,
			),
		).toBe(false)
		// App_admin non-mengajar dari /staff dibuatkan baris admin.
		const insert = plan.actions.find((a) => a.kind === 'insert-user')
		expect(insert?.kind === 'insert-user' && insert.user.role).toBe('admin')
	})

	test('pengawas murni tersinkron sebagai guru (0.9.6)', () => {
		const plan = planSync(
			snapshotWith([
				localUser({ id: 1, username: 'adminlokal', role: 'admin' }),
			]),
			centralWithStaff([
				profile('200', 'Pengawas Sekolah', 'pengawas1', ['pengawas']),
				profile('201', 'Kepala Sekolah', 'kepsek1', ['kepala_sekolah']),
			]),
		)
		const inserts = plan.actions.filter((a) => a.kind === 'insert-user')
		expect(inserts).toHaveLength(2)
		expect(
			inserts.every((a) => a.kind === 'insert-user' && a.user.role === 'guru'),
		).toBe(true)
		expect(plan.catatan.join(' ')).not.toContain('tidak disinkronkan')
	})
})

// Integrasi MariaDB sungguhan: hanya bila env uji eksplisit dan
// nama DB berpola uji.
//   PERPUS_NAIKTURUN_TEST=1 DB_NAME=gezyperpus_naikturun_test bun test tests/app-admin-naik-turun.test.ts
const integration =
	process.env.PERPUS_NAIKTURUN_TEST === '1' &&
	/_test$/.test(process.env.DB_NAME ?? '')

describe.skipIf(!integration)('naik/turun app_admin: integrasi MariaDB', () => {
	test('login SSO naik admin, lingkup dicabut turun petugas + sesi dicabut', async () => {
		const { join } = await import('node:path')
		const { runMigrations } = await import('../src/db/migrate.js')
		const { createPool } = await import('../src/db/pool.js')
		const { upsertUserFromClaims } = await import('../src/auth/identity.js')
		const pool = createPool({
			port: 3026,
			dbHost: process.env.DB_HOST ?? '127.0.0.1',
			dbPort: Number(process.env.DB_PORT ?? 3306),
			dbUser: process.env.DB_USER ?? 'root',
			dbPassword: process.env.DB_PASSWORD ?? '',
			dbName: process.env.DB_NAME as string,
		})
		try {
			await runMigrations(pool, join(import.meta.dir, '..', 'migrations'))
			await pool.query('DELETE FROM sessions')
			await pool.query('DELETE FROM users')
			// Admin lokal murni + guru petugas tertaut pusat.
			await pool.query(
				`INSERT INTO users (idp_subject, central_user_id, full_name, username, role, role_override, role_override_role, status)
				 VALUES (NULL, NULL, 'Admin Lokal', 'admin', 'admin', 1, 'admin', 'active'),
				        ('100', 100, 'Guru Petugas', 'guru1', 'petugas', 1, 'petugas', 'active')`,
			)
			const claims = (roles: string[]) => ({
				sub: '100',
				name: 'Guru Petugas',
				username: 'guru1',
				roles,
				school: 'SMP Negeri 1 Punggur',
			})
			// Naik: app_admin berlingkup tiba sebagai admin efektif.
			const naik = await upsertUserFromClaims(
				pool,
				claims(['guru', 'app_admin', 'admin']),
			)
			expect(naik.role).toBe('admin')
			await pool.query(
				'INSERT INTO sessions (id, user_id, access_token_enc, refresh_token_enc, expires_at) VALUES (?, ?, ?, ?, NOW() + INTERVAL 1 DAY)',
				['sesi-uji-naikturun', naik.id, 'x', 'y'],
			)
			// Turun: lingkup dicabut, kembali petugas, sesi lama hilang.
			const turun = await upsertUserFromClaims(
				pool,
				claims(['guru', 'app_admin']),
			)
			expect(turun.role).toBe('petugas')
			const [sessions] = await pool.query(
				'SELECT id FROM sessions WHERE user_id = ?',
				[turun.id],
			)
			expect((sessions as unknown[]).length).toBe(0)
			const [rows] = await pool.query(
				'SELECT role, role_override, role_override_role FROM users WHERE id = ?',
				[turun.id],
			)
			const row = (rows as Record<string, unknown>[])[0] as Record<
				string,
				unknown
			>
			expect(row.role).toBe('petugas')
			expect(Number(row.role_override)).toBe(1)
			expect(row.role_override_role).toBe('petugas')
		} finally {
			await pool.end()
		}
	}, 60000)
})
