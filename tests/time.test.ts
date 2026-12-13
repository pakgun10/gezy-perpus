import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import {
	type CollectionRule,
	computeDueAt,
	jakartaDateKey,
} from '../src/circulation/circulation.js'
import { createPool } from '../src/db/pool.js'
import { formatJakartaDate, formatJakartaDateTime } from '../src/time.js'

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

describe('pemformatan waktu Asia/Jakarta (regresi +7 jam 0.5.1)', () => {
	test('instant UTC sinkronisasi tampil sekali konversi', () => {
		// Selesai 22.35.37 WIB 13/12/2026 = 15.35.37 UTC.
		// Bug lama menampilkannya 14/12/2026, 05.35.37.
		expect(formatJakartaDateTime(new Date('2026-12-13T15:35:37Z'))).toBe(
			'13/12/2026, 22.35.37',
		)
	})

	test('tanggal jatuh tempo tidak bergeser hari', () => {
		const borrowedAt = new Date('2026-12-13T15:35:37Z') // 22.35 WIB
		const dueAt = computeDueAt({
			now: borrowedAt,
			role: 'murid',
			rule: UMUM,
			termEndsOn: null,
		})
		// 7 hari kalender Jakarta sesudah 13/12 = akhir 20/12 WIB.
		expect(jakartaDateKey(dueAt)).toBe('2026-12-20')
		expect(formatJakartaDate(dueAt)).toBe('20 Des 2026')
		expect(formatJakartaDateTime(dueAt)).toBe('20/12/2026, 23.59.59')
	})

	test('pool memaku time_zone sesi MariaDB ke UTC', async () => {
		const pool = createPool({
			port: 3026,
			dbHost: '127.0.0.1',
			dbPort: 3306,
			dbUser: 'uji',
			dbPassword: 'uji',
			dbName: 'uji',
		})
		const queries: string[] = []
		const fakeConnection = {
			query: (sql: string) => {
				queries.push(sql)
				return Promise.resolve([])
			},
		}
		// Event 'connection' terbit untuk tiap koneksi baru pool;
		// handler harus mengatur zona sesi sebelum query aplikasi.
		;(pool as unknown as { emit: (e: string, c: unknown) => void }).emit(
			'connection',
			fakeConnection,
		)
		expect(queries).toEqual(["SET time_zone = '+00:00'"])
		await pool.end()
	})

	test('UI memformat tanggal-waktu eksplisit Asia/Jakarta', async () => {
		const html = await readFile(
			new URL('../index.html', import.meta.url),
			'utf8',
		)
		expect(html).toContain(
			"toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })",
		)
		expect(html).not.toMatch(/new Date\([^)]*\)\.toLocaleString\('id-ID'\)/)
		expect(html).toContain('fmtDateTime(last.startedAt)')
		expect(html).toContain('fmtDateTime(r.startedAt)')
		expect(html).toContain('fmtDateTime(n.createdAt)')
	})
})
