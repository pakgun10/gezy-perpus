import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { loadGezyLoginConfig } from '../src/config.js'
import type { DbPool } from '../src/db/pool.js'
import type {
	DirectoryEnrollment,
	DirectoryProfile,
} from '../src/directory/client.js'
import {
	type CentralData,
	type LocalSnapshot,
	type LocalUser,
	parseCentralClassCode,
	planSync,
	runSync,
} from '../src/directory/sync.js'

const SESSION_KEY = randomBytes(32).toString('base64')

function profile(
	sub: string,
	name: string,
	username: string,
	roles: string[],
	extra: Partial<DirectoryProfile> = {},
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
		...extra,
	}
}

function enrollment(
	id: number,
	studentUserId: number,
	classId: number,
): DirectoryEnrollment {
	return {
		id,
		studentUserId,
		classId,
		classCode: '7.5',
		studentName: null,
		leftAt: null,
	}
}

const period = {
	id: 3,
	academicYear: '2026/2027',
	semester: 'Ganjil',
	startsOn: null,
	endsOn: null,
}

function emptySnapshot(): LocalSnapshot {
	return { users: [], years: [], terms: [], classes: [], enrollments: [] }
}

function centralBasic(): CentralData {
	return {
		period,
		classes: [
			{
				id: 50,
				periodId: 3,
				code: '7.5',
				name: 'Kelas 7.5',
				wali: { sub: '100', name: 'Guru Wali', username: 'guru1' },
			},
		],
		staffProfiles: new Map([
			[
				'100',
				profile('100', 'Guru Wali', 'guru1', ['guru'], { phone: '0811' }),
			],
		]),
		enrollmentByStudent: new Map([[200, enrollment(900, 200, 50)]]),
		closedEnrollments: [],
		studentProfiles: new Map([
			['200', profile('200', 'Murid Satu', '00123', ['murid'])],
		]),
		fetchErrors: [],
		ortuCount: 1,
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
		school: null,
		role: 'murid',
		centralRole: null,
		roleOverride: false,
		status: 'active',
		...partial,
		roleOverrideRole: partial.roleOverrideRole ?? null,
	}
}

describe('pemetaan kelas pusat', () => {
	test('kode 7.5 / VII-5 / Kelas 8.2', () => {
		expect(parseCentralClassCode('7.5')).toEqual({
			gradeLevel: 7,
			name: 'VII-5',
		})
		expect(parseCentralClassCode('VII-5')).toEqual({
			gradeLevel: 7,
			name: 'VII-5',
		})
		expect(parseCentralClassCode('Kelas 8.2')).toEqual({
			gradeLevel: 8,
			name: 'VIII-2',
		})
		expect(parseCentralClassCode('abc')).toBeNull()
	})
})

describe('planSync', () => {
	test('membuat periode, guru, kelas+wali, murid, enrolmen', () => {
		const plan = planSync(emptySnapshot(), centralBasic())
		expect(plan.counts.periode?.dibuat).toBe(1)
		expect(plan.counts.guru?.dibuat).toBe(1)
		expect(plan.counts.kelas?.dibuat).toBe(1)
		expect(plan.counts.murid?.dibuat).toBe(1)
		expect(plan.counts.enrolmen?.dibuat).toBe(1)
		expect(plan.errors).toEqual([])
		expect(plan.catatan.join(' ')).toContain('orang tua/wali')
		const kinds = plan.actions.map((a) => a.kind)
		expect(kinds).toEqual([
			'insert-year',
			'insert-term',
			'insert-user',
			'insert-class',
			'insert-user',
			'insert-enrollment',
		])
		const guru = plan.actions.find((a) => a.kind === 'insert-user')
		const kelas = plan.actions.find((a) => a.kind === 'insert-class')
		expect(kelas?.kind === 'insert-class' && kelas.homeroomTeacherId).toBe(
			guru?.id ?? null,
		)
	})

	test('override petugas dipertahankan, yang hilang dinonaktifkan, admin lokal tak disentuh', () => {
		const snapshot: LocalSnapshot = {
			users: [
				localUser({
					id: 1,
					idpSubject: 'local:admin',
					fullName: 'Admin Lokal',
					username: 'adminlokal',
					role: 'admin',
				}),
				localUser({
					id: 2,
					idpSubject: '100',
					centralUserId: 100,
					fullName: 'Guru Wali',
					username: 'guru1',
					phone: '0800',
					school: 'SMP Negeri 1 Punggur',
					role: 'petugas',
					centralRole: 'guru',
					roleOverride: true,
				}),
				localUser({
					id: 3,
					idpSubject: '201',
					centralUserId: 201,
					fullName: 'Murid Hilang',
					username: '00201',
					role: 'murid',
					centralRole: 'murid',
				}),
				localUser({
					id: 4,
					idpSubject: '101',
					centralUserId: 101,
					fullName: 'Guru Hilang',
					username: 'guru2',
					role: 'guru',
					centralRole: 'guru',
				}),
				localUser({
					id: 5,
					idpSubject: '102',
					centralUserId: 102,
					fullName: 'Admin Pusat',
					username: 'adminpusat',
					role: 'admin',
					centralRole: 'admin',
				}),
			],
			years: [
				{
					id: 1,
					name: '2026/2027',
					startsOn: '2026-07-01',
					endsOn: '2027-06-30',
				},
			],
			terms: [
				{
					id: 5,
					academicYearId: 1,
					centralId: 3,
					name: 'Ganjil-2026/2027',
					startsOn: '2026-07-01',
					endsOn: '2026-12-31',
				},
			],
			classes: [
				{
					id: 10,
					termId: 5,
					centralId: 50,
					name: 'VII-5',
					gradeLevel: 7,
					homeroomTeacherId: 2,
				},
			],
			enrollments: [
				{
					id: 20,
					studentId: 3,
					classId: 10,
					termId: 5,
					centralId: 800,
					status: 'active',
				},
			],
		}
		const plan = planSync(snapshot, centralBasic())
		// Petugas: phone diperbarui, peran tetap petugas.
		const updatePetugas = plan.actions.find(
			(a) => a.kind === 'update-user' && a.id === 2,
		)
		expect(
			updatePetugas?.kind === 'update-user' && updatePetugas.user.role,
		).toBe('petugas')
		expect(
			updatePetugas?.kind === 'update-user' && updatePetugas.user.phone,
		).toBe('0811')
		expect(
			updatePetugas?.kind === 'update-user' && updatePetugas.user.centralRole,
		).toBe('guru')
		// Murid + guru hilang dinonaktifkan; enrolmen murid moved.
		const deactivated = plan.actions
			.filter((a) => a.kind === 'deactivate-user')
			.map((a) => a.id)
			.sort()
		expect(deactivated).toEqual([3, 4])
		expect(
			plan.actions.some(
				(a) =>
					a.kind === 'update-enrollment' && a.id === 20 && a.status === 'moved',
			),
		).toBe(true)
		// Admin lokal murni (1) dan admin pusat (5) tidak disentuh.
		expect(
			plan.actions.some((a) => 'id' in a && (a.id === 1 || a.id === 5)),
		).toBe(false)
		expect(plan.catatan.join(' ')).toContain('Admin Lokal')
	})

	test('Genap: enrolmen term aktif menutup enrolmen aktif term lain jadi moved (0.9.0)', () => {
		const central = centralBasic()
		central.period = {
			id: 4,
			academicYear: '2026/2027',
			semester: 'Genap',
			startsOn: null,
			endsOn: null,
		}
		central.classes = [
			{
				id: 60,
				periodId: 4,
				code: '7.5',
				name: 'Kelas 7.5',
				wali: { sub: '100', name: 'Guru Wali', username: 'guru1' },
			},
		]
		central.enrollmentByStudent = new Map([[200, enrollment(902, 200, 60)]])
		const snapshot: LocalSnapshot = {
			users: [
				localUser({
					id: 2,
					idpSubject: '100',
					centralUserId: 100,
					fullName: 'Guru Wali',
					username: 'guru1',
					phone: '0811',
					school: 'SMP Negeri 1 Punggur',
					role: 'guru',
					centralRole: 'guru',
				}),
				localUser({
					id: 7,
					idpSubject: '200',
					centralUserId: 200,
					fullName: 'Murid Satu',
					username: '00123',
					school: 'SMP Negeri 1 Punggur',
					role: 'murid',
					centralRole: 'murid',
				}),
			],
			years: [
				{
					id: 1,
					name: '2026/2027',
					startsOn: '2026-07-01',
					endsOn: '2027-06-30',
				},
			],
			terms: [
				{
					id: 5,
					academicYearId: 1,
					centralId: 3,
					name: 'Ganjil-2026/2027',
					startsOn: '2026-07-01',
					endsOn: '2026-12-31',
				},
			],
			classes: [
				{
					id: 10,
					termId: 5,
					centralId: 50,
					name: 'VII-5',
					gradeLevel: 7,
					homeroomTeacherId: 2,
				},
			],
			enrollments: [
				{
					id: 20,
					studentId: 7,
					classId: 10,
					termId: 5,
					centralId: 900,
					status: 'active',
				},
				{
					id: 21,
					studentId: 7,
					classId: 9,
					termId: 2,
					centralId: 700,
					status: 'active',
				},
			],
		}
		const plan = planSync(snapshot, central)
		expect(plan.counts.periode?.dibuat).toBe(1)
		expect(plan.counts.enrolmen?.dibuat).toBe(1)
		expect(plan.counts.enrolmen?.diperbarui).toBe(2)
		const moved = plan.actions
			.filter((a) => a.kind === 'update-enrollment' && a.status === 'moved')
			.map((a) => a.id)
			.sort()
		expect(moved).toEqual([20, 21])
		expect(plan.catatan.join(' ')).toContain(
			'2 enrolmen aktif term lama ditutup',
		)
	})

	test('pusat nonaktif belum ada lokal dilewati; turunan tidak yatim (0.9.4)', () => {
		const central = centralBasic()
		central.staffProfiles = new Map([
			[
				'100',
				profile('100', 'Guru Wali', 'guru1', ['guru'], {
					status: 'nonaktif',
				}),
			],
		])
		central.studentProfiles = new Map([
			[
				'200',
				profile('200', 'Murid Satu', '00123', ['murid'], {
					status: 'nonaktif',
				}),
			],
		])
		const plan = planSync(emptySnapshot(), central)
		expect(plan.counts.guru?.dibuat).toBe(0)
		expect(plan.counts.guru?.dilewati).toBe(1)
		expect(plan.counts.murid?.dibuat).toBe(0)
		expect(plan.counts.murid?.dilewati).toBe(1)
		expect(plan.counts.enrolmen?.dibuat).toBe(0)
		expect(plan.errors).toEqual([])
		expect(plan.actions.some((a) => a.kind === 'insert-user')).toBe(false)
		expect(plan.actions.some((a) => a.kind === 'insert-enrollment')).toBe(false)
		const kelas = plan.actions.find((a) => a.kind === 'insert-class')
		expect(kelas?.kind === 'insert-class' && kelas.homeroomTeacherId).toBe(null)
		expect(plan.catatan.join(' ')).toContain(
			'Guru Wali (guru1) nonaktif dan belum ada lokal; tidak dibuat.',
		)
		expect(plan.catatan.join(' ')).toContain(
			'Murid Satu (00123) nonaktif dan belum ada lokal; tidak dibuat.',
		)
	})

	test('pusat nonaktif sudah ada lokal: dinonaktifkan, enrolmen ditutup, wali tidak ditunjuk (0.9.4)', () => {
		const central = centralBasic()
		central.staffProfiles = new Map([
			[
				'100',
				profile('100', 'Guru Wali', 'guru1', ['guru'], {
					status: 'nonaktif',
					phone: '0811',
				}),
			],
		])
		central.studentProfiles = new Map([
			[
				'200',
				profile('200', 'Murid Satu', '00123', ['murid'], {
					status: 'nonaktif',
				}),
			],
		])
		const snapshot: LocalSnapshot = {
			users: [
				localUser({
					id: 2,
					idpSubject: '100',
					centralUserId: 100,
					fullName: 'Guru Wali',
					username: 'guru1',
					phone: '0811',
					school: 'SMP Negeri 1 Punggur',
					role: 'guru',
					centralRole: 'guru',
				}),
				localUser({
					id: 7,
					idpSubject: '200',
					centralUserId: 200,
					fullName: 'Murid Satu',
					username: '00123',
					school: 'SMP Negeri 1 Punggur',
					role: 'murid',
					centralRole: 'murid',
				}),
			],
			years: [
				{
					id: 1,
					name: '2026/2027',
					startsOn: '2026-07-01',
					endsOn: '2027-06-30',
				},
			],
			terms: [
				{
					id: 5,
					academicYearId: 1,
					centralId: 3,
					name: 'Ganjil-2026/2027',
					startsOn: '2026-07-01',
					endsOn: '2026-12-31',
				},
			],
			classes: [
				{
					id: 10,
					termId: 5,
					centralId: 50,
					name: 'VII-5',
					gradeLevel: 7,
					homeroomTeacherId: null,
				},
			],
			enrollments: [
				{
					id: 20,
					studentId: 7,
					classId: 10,
					termId: 5,
					centralId: 900,
					status: 'active',
				},
			],
		}
		const plan = planSync(snapshot, central)
		const deactivated = plan.actions
			.filter((a) => a.kind === 'deactivate-user')
			.map((a) => a.id)
			.sort()
		expect(deactivated).toEqual([2, 7])
		// Enrolmen aktif ditutup moved, tidak dihidupkan/dibuat baru.
		expect(
			plan.actions.some(
				(a) =>
					a.kind === 'update-enrollment' && a.id === 20 && a.status === 'moved',
			),
		).toBe(true)
		expect(plan.actions.some((a) => a.kind === 'insert-enrollment')).toBe(false)
		expect(plan.counts.enrolmen?.dibuat).toBe(0)
		// Kelas tidak ditunjuk wali guru nonaktif.
		expect(
			plan.actions.some(
				(a) => a.kind === 'update-class' && a.homeroomTeacherId === 2,
			),
		).toBe(false)
		expect(plan.catatan.join(' ')).toContain(
			'dinonaktifkan mengikuti status pusat',
		)
		expect(plan.catatan.join(' ')).toContain('tidak dibuat/dihidupkan')
	})

	test('kelas tak terpetakan dan murid kelasnya gagal menjadi Baris Gagal', () => {
		const central = centralBasic()
		central.classes = [
			{ id: 51, periodId: 3, code: 'XYZ', name: 'Kelas Aneh', wali: null },
		]
		central.enrollmentByStudent = new Map([[200, enrollment(900, 200, 51)]])
		const plan = planSync(emptySnapshot(), central)
		expect(plan.counts.kelas?.gagal).toBe(1)
		expect(plan.counts.murid?.gagal).toBe(1)
		expect(plan.errors.map((e) => e.entitas)).toEqual(['kelas', 'murid'])
	})
})

// --- Runner dengan pool + fetch palsu ---------------------------------------

function fakePool(): { pool: DbPool; queries: string[] } {
	const queries: string[] = []
	let insertId = 1000
	const pool = {
		query: async (sql: string) => {
			queries.push(sql)
			if (sql.startsWith('INSERT INTO sync_runs')) {
				return [{ insertId: 7 }]
			}
			if (sql.startsWith('INSERT INTO')) {
				return [{ insertId: insertId++ }]
			}
			if (sql.startsWith('SELECT')) return [[]]
			return [{ affectedRows: 1 }]
		},
	} as unknown as DbPool
	return { pool, queries }
}

function fakeFetch(url: string): Promise<Response> {
	const json = (body: unknown) =>
		Promise.resolve(
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			}),
		)
	if (url.includes('/oauth/token')) return json({ access_token: 'token-uji' })
	if (url.includes('/periods/active')) {
		return json({
			period: { id: 3, academic_year: '2026/2027', semester: 'Ganjil' },
		})
	}
	if (url.includes('/classes?')) {
		return json({
			classes: [
				{
					id: 50,
					period_id: 3,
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
					id: 900,
					student_user_id: 200,
					class_id: 50,
					class_code: '7.5',
					student_nama: 'Murid Satu',
					left_at: null,
				},
			],
		})
	}
	if (url.includes('/classes/50/students')) {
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
				parents: [{ sub: '99', name: 'Ortu', username: 'ortu' }],
			},
		})
	}
	return json({})
}

describe('runSync', () => {
	const config = loadGezyLoginConfig({
		SESSION_KEY,
		GEZYLOGIN_CLIENT_SECRET: 'rahasia-uji',
	})

	test('simulasi tidak menulis data master, hanya riwayat run', async () => {
		const { pool, queries } = fakePool()
		const report = await runSync(pool, config, {
			mode: 'simulasi',
			triggeredBy: { id: 1 },
			fetchFn: fakeFetch,
		})
		expect(report.status).toBe('selesai')
		expect(report.counts.murid?.dibuat).toBe(1)
		const writes = queries.filter(
			(q) => q.startsWith('INSERT INTO') || q.startsWith('UPDATE'),
		)
		expect(writes.every((q) => q.includes('sync_runs'))).toBe(true)
		expect(report.catatan.join(' ')).toContain('tidak ada data master')
	})

	test('terapkan menulis data master', async () => {
		const { pool, queries } = fakePool()
		const report = await runSync(pool, config, {
			mode: 'terapkan',
			triggeredBy: { id: 1 },
			fetchFn: fakeFetch,
		})
		expect(report.status).toBe('selesai')
		expect(queries.some((q) => q.startsWith('INSERT INTO users'))).toBe(true)
		expect(queries.some((q) => q.startsWith('INSERT INTO classes'))).toBe(true)
		expect(queries.some((q) => q.startsWith('INSERT INTO enrollments'))).toBe(
			true,
		)
		// Mapel/penugasan tidak pernah disentuh.
		expect(queries.join(' ')).not.toContain('subjects')
		expect(queries.join(' ')).not.toContain('teaching_assignments')
	})
})
