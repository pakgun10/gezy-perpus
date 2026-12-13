import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import type { Role } from '../src/auth/gezylogin.js'
import type { SessionService } from '../src/auth/sessions.js'
import { loadGezyLoginConfig } from '../src/config.js'
import type { DbPool } from '../src/db/pool.js'
import { createApiApp } from '../src/http/api-routes.js'
import {
	dedupeDrafts,
	planNotifications,
	planReservationReleases,
} from '../src/notifications/notifications.js'
import {
	buildCsv,
	parseDateRange,
	sortClassCirculation,
	summarizeFines,
} from '../src/reports/reports.js'
import { SchoolNameService } from '../src/school/school-name.js'
import { createApp } from '../src/server.js'

const SESSION_KEY = randomBytes(32).toString('base64')
// 13 Des 2026 10:00 WIB = 03:00 UTC.
const NOW = new Date('2026-12-13T03:00:00Z')

describe('rencana notifikasi', () => {
	const loan = (id: number, dueAt: string, status = 'aktif') => ({
		id,
		memberId: 10,
		title: `Buku ${id}`,
		dueAt: new Date(dueAt),
		status,
	})

	test('jatuh tempo H-2, H-1, hari-H; H-3 belum', () => {
		const drafts = planNotifications({
			loans: [
				loan(1, '2026-12-15T16:59:59Z'),
				loan(2, '2026-12-14T16:59:59Z'),
				loan(3, '2026-12-13T16:59:59Z'),
				loan(4, '2026-12-16T16:59:59Z'),
			],
			reservations: [],
			now: NOW,
		})
		expect(drafts.map((d) => d.loanId)).toEqual([1, 2, 3])
		expect(drafts.every((d) => d.type === 'jatuh_tempo')).toBe(true)
		expect(drafts[0]?.dedupKey).toBe('jatuh_tempo:loan:1:2026-12-13')
	})

	test('terlambat satu per hari, pinjaman kembali tidak dinotifikasi', () => {
		const drafts = planNotifications({
			loans: [
				loan(1, '2026-12-10T16:59:59Z'),
				loan(2, '2026-12-10T16:59:59Z', 'kembali'),
			],
			reservations: [],
			now: NOW,
		})
		expect(drafts).toHaveLength(1)
		expect(drafts[0]?.type).toBe('terlambat')
		expect(drafts[0]?.title).toContain('Terlambat 3 hari')
		// Hari berikutnya kunci berubah (pengingat harian sah).
		const besok = planNotifications({
			loans: [loan(1, '2026-12-10T16:59:59Z')],
			reservations: [],
			now: new Date('2026-12-14T03:00:00Z'),
		})
		expect(besok[0]?.dedupKey).toBe('terlambat:loan:1:2026-12-14')
	})

	test('reservasi siap; yang melewati ready_until tidak', () => {
		const drafts = planNotifications({
			loans: [],
			reservations: [
				{
					id: 5,
					memberId: 10,
					title: 'Siap',
					status: 'siap',
					readyUntil: new Date('2026-12-15T16:59:59Z'),
				},
				{
					id: 6,
					memberId: 10,
					title: 'Kedaluwarsa',
					status: 'siap',
					readyUntil: new Date('2026-12-12T16:59:59Z'),
				},
				{
					id: 7,
					memberId: 10,
					title: 'Menunggu',
					status: 'menunggu',
					readyUntil: null,
				},
			],
			now: NOW,
		})
		expect(drafts.map((d) => d.reservationId)).toEqual([5])
		expect(drafts[0]?.type).toBe('reservasi_siap')
	})

	test('dedup: kunci yang sudah ada dan dobel dalam rencana disaring', () => {
		const drafts = planNotifications({
			loans: [loan(1, '2026-12-14T16:59:59Z')],
			reservations: [],
			now: NOW,
		})
		const doubled = [...drafts, ...drafts]
		expect(dedupeDrafts(doubled, new Set())).toHaveLength(1)
		expect(
			dedupeDrafts(doubled, new Set(['jatuh_tempo:loan:1:2026-12-13'])),
		).toHaveLength(0)
	})
})

describe('pelepasan reservasi kedaluwarsa', () => {
	const ready = (
		id: number,
		bookId: number,
		memberId: number,
		copyId: number,
		readyUntil: string,
	) => ({
		id,
		bookId,
		memberId,
		readyCopyId: copyId,
		readyUntil: new Date(readyUntil),
	})

	test('diteruskan ke antrean pertama; tanpa antrean jadi tersedia', () => {
		const releases = planReservationReleases({
			ready: [
				ready(1, 100, 10, 1000, '2026-12-12T16:59:59Z'),
				ready(2, 200, 11, 2000, '2026-12-12T16:59:59Z'),
				ready(3, 300, 12, 3000, '2026-12-15T16:59:59Z'),
			],
			waiting: [
				{
					id: 9,
					bookId: 100,
					memberId: 20,
					reservedAt: new Date('2026-12-11T03:00:00Z'),
				},
				{
					id: 8,
					bookId: 100,
					memberId: 21,
					reservedAt: new Date('2026-12-10T03:00:00Z'),
				},
			],
			now: NOW,
		})
		expect(releases).toHaveLength(2)
		expect(releases[0]?.nextReservationId).toBe(8)
		expect(releases[0]?.nextMemberId).toBe(21)
		expect(releases[1]?.nextReservationId).toBeNull()
	})

	test('dua eksemplar kedaluwarsa buku sama tidak mengklaim antrean sama', () => {
		const releases = planReservationReleases({
			ready: [
				ready(1, 100, 10, 1000, '2026-12-12T16:59:59Z'),
				ready(2, 100, 11, 1001, '2026-12-12T16:59:59Z'),
			],
			waiting: [
				{
					id: 8,
					bookId: 100,
					memberId: 21,
					reservedAt: new Date('2026-12-10T03:00:00Z'),
				},
			],
			now: NOW,
		})
		expect(releases[0]?.nextReservationId).toBe(8)
		expect(releases[1]?.nextReservationId).toBeNull()
	})
})

describe('rentang tanggal laporan', () => {
	test('bawaan bulan berjalan Asia/Jakarta', () => {
		const range = parseDateRange({}, NOW)
		expect(range.from).toBe('2026-12-01')
		expect(range.to).toBe('2026-12-13')
		expect(range.fromInstant.toISOString()).toBe('2026-11-30T17:00:00.000Z')
		expect(range.toInstant.toISOString()).toBe('2026-12-13T16:59:59.000Z')
	})

	test('rentang eksplisit; tidak sah dan terbalik ditolak', () => {
		const range = parseDateRange({ from: '2026-11-01', to: '2026-11-30' }, NOW)
		expect(range.from).toBe('2026-11-01')
		expect(range.to).toBe('2026-11-30')
		expect(() => parseDateRange({ from: '2026-02-30' }, NOW)).toThrow()
		expect(() => parseDateRange({ to: 'kemarin' }, NOW)).toThrow()
		expect(() =>
			parseDateRange({ from: '2026-12-10', to: '2026-12-01' }, NOW),
		).toThrow()
	})
})

describe('CSV dan ringkasan laporan', () => {
	test('CSV escape koma, kutip, null', () => {
		const csv = buildCsv(
			['judul', 'anggota', 'denda'],
			[
				['Buku, "Bagus"', 'Siswa A', 1000],
				['Biasa', null, 0],
			],
		)
		expect(csv).toBe(
			'judul,anggota,denda\n"Buku, ""Bagus""",Siswa A,1000\nBiasa,,0',
		)
	})

	test('ringkasan denda tertagih/lunas/dibebaskan', () => {
		const summary = summarizeFines([
			{ fineAmount: 3000, finePaidAt: null, fineWaivedAt: null },
			{
				fineAmount: 2000,
				finePaidAt: '2026-12-12T03:00:00Z',
				fineWaivedAt: null,
			},
			{
				fineAmount: 1000,
				finePaidAt: null,
				fineWaivedAt: '2026-12-12T03:00:00Z',
			},
			{ fineAmount: 0, finePaidAt: null, fineWaivedAt: null },
			{ fineAmount: null, finePaidAt: null, fineWaivedAt: null },
		])
		expect(summary).toEqual({
			tertagihCount: 1,
			tertagihTotal: 3000,
			lunasCount: 1,
			lunasTotal: 2000,
			dibebaskanCount: 1,
			dibebaskanTotal: 1000,
		})
	})

	test('sirkulasi per kelas terurut pinjam terbanyak', () => {
		const sorted = sortClassCirculation([
			{ className: 'VII-5', borrowed: 3, returned: 2, overdue: 1 },
			{ className: 'VII-6', borrowed: 9, returned: 9, overdue: 0 },
			{ className: 'VIII-1', borrowed: 3, returned: 1, overdue: 2 },
		])
		expect(sorted.map((r) => r.className)).toEqual(['VII-6', 'VII-5', 'VIII-1'])
	})
})

// --- Otorisasi rute laporan + notifikasi -----------------------------------

const USERS: Record<number, Role> = {
	1: 'admin',
	2: 'petugas',
	3: 'guru',
	4: 'murid',
}

function fakePool(): DbPool {
	return {
		query: async (sql: string, params: unknown[] = []) => {
			if (sql.includes('FROM users WHERE id = ?')) {
				const id = Number(params[0])
				const role = USERS[id]
				if (role === undefined) return [[]]
				return [
					[
						{
							id,
							role,
							full_name: `Pengguna ${id}`,
							username: `user${id}`,
							central_user_id: id,
							idp_subject: String(id),
							status: 'active',
						},
					],
				]
			}
			if (sql.includes('FROM notifications WHERE user_id = ?')) {
				if (sql.includes('COUNT(*)')) {
					return [[{ total: 1, unread: 1 }]]
				}
				return [
					[
						{
							id: 7,
							type: 'terlambat',
							title: 'Terlambat: Buku',
							body: 'Segera kembalikan.',
							loan_id: 3,
							reservation_id: null,
							is_read: 0,
							created_at: new Date('2026-12-13T03:00:00Z'),
						},
					],
				]
			}
			if (sql.includes('AS borrowed')) return [[{ borrowed: 0 }]]
			if (sql.includes('COUNT(*) AS total')) return [[{ total: 0 }]]
			if (sql.startsWith('SELECT')) return [[]]
			return [{ affectedRows: 1, insertId: 1 }]
		},
	} as unknown as DbPool
}

const fakeSessions = {
	resolveSession: async (request: Request) => {
		const cookie = request.headers.get('cookie') ?? ''
		const match = cookie.match(/gezyperpus_session=(\d+)/)
		return match ? { userId: Number(match[1]) } : null
	},
} as unknown as SessionService

function makeApp() {
	const pool = fakePool()
	const config = loadGezyLoginConfig({ SESSION_KEY })
	const schoolName = new SchoolNameService(pool, config)
	const apiApp = createApiApp(pool, {
		sessions: fakeSessions,
		config,
		schoolName,
	})
	return createApp(pool, undefined, { apiApp })
}

async function call(
	app: ReturnType<typeof makeApp>,
	path: string,
	userId: number | null,
	init: RequestInit = {},
) {
	const headers = new Headers(init.headers)
	if (userId !== null) headers.set('cookie', `gezyperpus_session=${userId}`)
	return app.handle(
		new Request(`http://localhost${path}`, { ...init, headers }),
	)
}

describe('otorisasi laporan', () => {
	test('murid dan guru 403, petugas dan admin boleh, tanpa sesi 401', async () => {
		const app = makeApp()
		for (const path of [
			'/api/v1/reports/summary',
			'/api/v1/reports/active-loans',
			'/api/v1/reports/overdue.csv',
			'/api/v1/reports/popular',
			'/api/v1/reports/by-class',
			'/api/v1/reports/fines',
			'/api/v1/reports/collection',
		]) {
			expect((await call(app, path, 4)).status).toBe(403)
			expect((await call(app, path, 3)).status).toBe(403)
			expect((await call(app, path, 2)).status).toBe(200)
			expect((await call(app, path, 1)).status).toBe(200)
			expect((await call(app, path, null)).status).toBe(401)
		}
	})

	test('rentang tanggal tidak sah 400 untuk petugas', async () => {
		const app = makeApp()
		const res = await call(
			app,
			'/api/v1/reports/summary?from=2026-12-10&to=2026-12-01',
			2,
		)
		expect(res.status).toBe(400)
	})
})

describe('notifikasi saya', () => {
	test('semua peran membaca miliknya; tandai dibaca jalan', async () => {
		const app = makeApp()
		const res = await call(app, '/api/v1/my/notifications', 4)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			unread: number
			notifications: { type: string }[]
		}
		expect(body.unread).toBe(1)
		expect(body.notifications[0]?.type).toBe('terlambat')
		expect(
			(
				await call(app, '/api/v1/my/notifications/7/read', 4, {
					method: 'POST',
				})
			).status,
		).toBe(200)
		expect(
			(
				await call(app, '/api/v1/my/notifications/read-all', 4, {
					method: 'POST',
				})
			).status,
		).toBe(200)
		expect((await call(app, '/api/v1/my/notifications', null)).status).toBe(401)
	})
})
