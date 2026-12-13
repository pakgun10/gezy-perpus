import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import type { Role } from '../src/auth/gezylogin.js'
import type { SessionService } from '../src/auth/sessions.js'
import {
	assertQuota,
	type CollectionRule,
	checkRenewal,
	computeDueAt,
	computeFine,
	computeRenewedDueAt,
	jakartaDateKey,
	nextInQueue,
	overdueDays,
	queuePosition,
	reservationReadyUntil,
	validateBorrow,
	validateWaiveNote,
	waitingQueue,
} from '../src/circulation/circulation.js'
import { loadGezyLoginConfig } from '../src/config.js'
import type { DbPool } from '../src/db/pool.js'
import { createApiApp } from '../src/http/api-routes.js'
import { SchoolNameService } from '../src/school/school-name.js'
import { createApp } from '../src/server.js'

const UMUM: CollectionRule = {
	id: 1,
	code: 'umum',
	name: 'Umum',
	loanDaysStudent: 7,
	loanDaysStaff: 14,
	loanUntilTermEnd: false,
	quotaStudent: 2,
	quotaStaff: 5,
	finePerDay: 1000,
	maxRenewals: 1,
	isActive: true,
}

const PAKET: CollectionRule = {
	id: 2,
	code: 'paket',
	name: 'Paket',
	loanDaysStudent: null,
	loanDaysStaff: null,
	loanUntilTermEnd: true,
	quotaStudent: 15,
	quotaStaff: 15,
	finePerDay: 0,
	maxRenewals: 0,
	isActive: true,
}

// Senin 2026-12-14 09:00 WIB = 02:00 UTC.
const NOW = new Date('2026-12-14T02:00:00Z')

describe('jatuh tempo per jenis koleksi', () => {
	test('umum murid 7 hari, staf 14 hari, akhir hari Jakarta', () => {
		const murid = computeDueAt({
			now: NOW,
			role: 'murid',
			rule: UMUM,
			termEndsOn: null,
		})
		expect(jakartaDateKey(murid)).toBe('2026-12-21')
		expect(murid.toISOString()).toBe('2026-12-21T16:59:59.000Z')
		for (const role of ['guru', 'petugas', 'admin'] as const) {
			const staf = computeDueAt({
				now: NOW,
				role,
				rule: UMUM,
				termEndsOn: null,
			})
			expect(jakartaDateKey(staf)).toBe('2026-12-28')
		}
	})

	test('paket jatuh tempo akhir term aktif', () => {
		const due = computeDueAt({
			now: NOW,
			role: 'murid',
			rule: PAKET,
			termEndsOn: '2026-12-31',
		})
		expect(jakartaDateKey(due)).toBe('2026-12-31')
		expect(due.toISOString()).toBe('2026-12-31T16:59:59.000Z')
	})

	test('paket tanpa term aktif galatnya jelas', () => {
		expect(() =>
			computeDueAt({
				now: NOW,
				role: 'murid',
				rule: PAKET,
				termEndsOn: null,
			}),
		).toThrow('periode aktif tidak ditemukan')
		expect(() =>
			computeDueAt({
				now: NOW,
				role: 'murid',
				rule: PAKET,
				termEndsOn: '2026-12-01',
			}),
		).toThrow('sudah berakhir')
	})
})

describe('kuota per jenis', () => {
	test('15 paket + 2 umum bersamaan lolos, ke-16 paket ditolak', () => {
		// 14 paket aktif: paket ke-15 masih boleh.
		expect(() =>
			assertQuota({ rule: PAKET, role: 'murid', activeLoansOfType: 14 }),
		).not.toThrow()
		// 15 paket aktif tidak menghalangi umum (kuota per jenis),
		// dan 1 umum aktif masih boleh umum ke-2.
		expect(() =>
			assertQuota({ rule: UMUM, role: 'murid', activeLoansOfType: 1 }),
		).not.toThrow()
		expect(() =>
			assertQuota({ rule: PAKET, role: 'murid', activeLoansOfType: 15 }),
		).toThrow('Kuota jenis Paket penuh: 15 dari 15')
		expect(() =>
			assertQuota({ rule: UMUM, role: 'murid', activeLoansOfType: 2 }),
		).toThrow('Kuota jenis Umum penuh: 2 dari 2')
	})

	test('kuota staf dan kuota 0 (referensi)', () => {
		expect(() =>
			assertQuota({ rule: UMUM, role: 'guru', activeLoansOfType: 4 }),
		).not.toThrow()
		expect(() =>
			assertQuota({ rule: UMUM, role: 'guru', activeLoansOfType: 5 }),
		).toThrow('5 dari 5')
		const referensi = { ...UMUM, name: 'Referensi', quotaStudent: 0 }
		expect(() =>
			assertQuota({ rule: referensi, role: 'murid', activeLoansOfType: 0 }),
		).toThrow('tidak boleh dipinjam pulang')
	})
})

describe('denda snapshot', () => {
	const due = computeDueAt({
		now: NOW,
		role: 'murid',
		rule: UMUM,
		termEndsOn: null,
	}) // 2026-12-21 akhir hari Jakarta

	test('tepat waktu dan lebih awal dendanya 0', () => {
		expect(
			computeFine({
				dueAt: due,
				returnedAt: new Date('2026-12-21T10:00:00Z'), // 17:00 WIB hari H
				finePerDaySnapshot: 1000,
			}),
		).toEqual({ overdueDays: 0, fineAmount: 0 })
		expect(overdueDays(due, NOW)).toBe(0)
	})

	test('terlambat N hari kalender Jakarta', () => {
		// Kembali 2026-12-24 08:00 WIB: lewat 3 hari kalender.
		expect(
			computeFine({
				dueAt: due,
				returnedAt: new Date('2026-12-24T01:00:00Z'),
				finePerDaySnapshot: 1000,
			}),
		).toEqual({ overdueDays: 3, fineAmount: 3000 })
		// Lewat tengah malam Jakarta sedikit saja sudah 1 hari.
		expect(overdueDays(due, new Date('2026-12-21T17:30:00Z'))).toBe(1)
	})

	test('snapshot Rp0 tetap 0 walau aturan jenis berubah', () => {
		const ruleBerubah = { ...PAKET, finePerDay: 5000 }
		expect(ruleBerubah.finePerDay).toBe(5000)
		expect(
			computeFine({
				dueAt: due,
				returnedAt: new Date('2027-01-10T01:00:00Z'),
				finePerDaySnapshot: 0, // snapshot saat dipinjam
			}).fineAmount,
		).toBe(0)
	})
})

describe('perpanjangan', () => {
	const due = computeDueAt({
		now: NOW,
		role: 'murid',
		rule: UMUM,
		termEndsOn: null,
	})
	const base = {
		rule: UMUM,
		renewalsUsed: 0,
		dueAt: due,
		now: NOW,
		hasWaitingReservation: false,
	}

	test('sah: jatuh tempo lama + lama pinjam peran', () => {
		expect(checkRenewal(base).ok).toBe(true)
		const renewed = computeRenewedDueAt({
			dueAt: due,
			role: 'murid',
			rule: UMUM,
			termEndsOn: null,
		})
		expect(jakartaDateKey(renewed)).toBe('2026-12-28')
	})

	test('ditolak bila ada reservasi menunggu', () => {
		const check = checkRenewal({ ...base, hasWaitingReservation: true })
		expect(check.ok).toBe(false)
		expect(check.reason).toContain('antre reservasi')
	})

	test('ditolak bila terlambat atau melewati batas', () => {
		expect(
			checkRenewal({ ...base, now: new Date('2026-12-23T02:00:00Z') }).reason,
		).toContain('sudah terlambat')
		expect(checkRenewal({ ...base, renewalsUsed: 1 }).reason).toContain(
			'Batas perpanjangan',
		)
		expect(checkRenewal({ ...base, rule: PAKET }).reason).toContain(
			'tidak bisa diperpanjang',
		)
	})
})

describe('antrean reservasi', () => {
	const entries = [
		{
			id: 3,
			memberId: 30,
			status: 'menunggu',
			reservedAt: new Date('2026-12-14T03:00:00Z'),
		},
		{
			id: 1,
			memberId: 10,
			status: 'menunggu',
			reservedAt: new Date('2026-12-14T01:00:00Z'),
		},
		{
			id: 2,
			memberId: 20,
			status: 'siap',
			reservedAt: new Date('2026-12-13T01:00:00Z'),
		},
		{
			id: 4,
			memberId: 40,
			status: 'menunggu',
			reservedAt: new Date('2026-12-14T01:00:00Z'),
		},
	]

	test('yang duluan mengantre duluan; siap tidak ikut antrean', () => {
		expect(waitingQueue(entries).map((e) => e.id)).toEqual([1, 4, 3])
		expect(nextInQueue(entries)?.memberId).toBe(10)
		expect(queuePosition(entries, 40)).toBe(2)
		expect(queuePosition(entries, 20)).toBeNull()
	})

	test('batas ambil 2 hari kalender Jakarta', () => {
		expect(jakartaDateKey(reservationReadyUntil(NOW))).toBe('2026-12-16')
	})
})

describe('validasi masukan', () => {
	test('pinjam butuh barcode dan anggota', () => {
		expect(validateBorrow({ barcode: 'PKT-1', username: '00123' })).toEqual({
			barcode: 'PKT-1',
			memberId: null,
			username: '00123',
		})
		expect(() => validateBorrow({ barcode: 'PKT-1' })).toThrow('Anggota wajib')
		expect(() => validateBorrow({ barcode: 'ada spasi', memberId: 1 })).toThrow(
			'Barcode',
		)
	})

	test('bebaskan denda wajib beralasan', () => {
		expect(validateWaiveNote({ note: 'sakit, surat dokter' })).toBe(
			'sakit, surat dokter',
		)
		expect(() => validateWaiveNote({})).toThrow('wajib diisi')
		expect(() => validateWaiveNote({ note: '  ' })).toThrow('wajib diisi')
	})
})

// --- Otorisasi peran rute sirkulasi -----------------------------------------

const SESSION_KEY = randomBytes(32).toString('base64')
const ROLES: Record<number, Role> = {
	1: 'admin',
	2: 'petugas',
	3: 'guru',
	4: 'murid',
}

function makeApp() {
	const pool = {
		query: async (sql: string, params: unknown[] = []) => {
			if (sql.includes('FROM users WHERE id = ?')) {
				const id = Number(params[0])
				const role = ROLES[id]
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
			if (sql.includes('COUNT(*) AS total')) return [[{ total: 0 }]]
			return [[]]
		},
	} as unknown as DbPool
	const sessions = {
		resolveSession: async (request: Request) => {
			const cookie = request.headers.get('cookie') ?? ''
			const match = cookie.match(/gezyperpus_session=(\d+)/)
			return match ? { userId: Number(match[1]) } : null
		},
	} as unknown as SessionService
	const config = loadGezyLoginConfig({ SESSION_KEY })
	const schoolName = new SchoolNameService(pool, config, async () => {
		throw new Error('pusat mati')
	})
	const apiApp = createApiApp(pool, { sessions, config, schoolName })
	return createApp(pool, undefined, { apiApp })
}

function req(path: string, userId?: number, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers)
	if (userId !== undefined)
		headers.set('cookie', `gezyperpus_session=${userId}`)
	return new Request(`http://localhost${path}`, { ...init, headers })
}

function postJson(body: unknown): RequestInit {
	return {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	}
}

describe('otorisasi sirkulasi', () => {
	test('transaksi khusus petugas/admin; murid/guru 403', async () => {
		const app = makeApp()
		for (const userId of [3, 4]) {
			expect(
				(
					await app.handle(
						req(
							'/api/v1/loans',
							userId,
							postJson({ barcode: 'X', memberId: 4 }),
						),
					)
				).status,
			).toBe(403)
			expect(
				(
					await app.handle(
						req('/api/v1/returns', userId, postJson({ barcode: 'X' })),
					)
				).status,
			).toBe(403)
			expect(
				(
					await app.handle(
						req('/api/v1/loans/1/fine/pay', userId, { method: 'POST' }),
					)
				).status,
			).toBe(403)
			expect((await app.handle(req('/api/v1/loans', userId))).status).toBe(403)
			expect(
				(await app.handle(req('/api/v1/reservations', userId))).status,
			).toBe(403)
		}
		// Tanpa sesi 401.
		expect((await app.handle(req('/api/v1/my/loans'))).status).toBe(401)
	})

	test('anggota melihat pinjaman/reservasi sendiri; petugas validasi jalan', async () => {
		const app = makeApp()
		const mine = await app.handle(req('/api/v1/my/loans', 4))
		expect(mine.status).toBe(200)
		expect(((await mine.json()) as { total: number }).total).toBe(0)
		const myRes = await app.handle(req('/api/v1/my/reservations', 4))
		expect(myRes.status).toBe(200)
		// Petugas lolos otorisasi, gagal validasi (barcode kosong).
		const bad = await app.handle(
			req('/api/v1/loans', 2, postJson({ memberId: 4 })),
		)
		expect(bad.status).toBe(400)
		// Bebaskan denda tanpa alasan ditolak sebelum menyentuh DB.
		const waive = await app.handle(
			req('/api/v1/loans/1/fine/waive', 2, postJson({})),
		)
		expect(waive.status).toBe(400)
	})
})
