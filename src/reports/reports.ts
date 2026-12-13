/**
 * Logika murni laporan (0.5.0): rentang tanggal Asia/Jakarta
 * (bawaan bulan berjalan), pembangun CSV, dan ringkasan denda.
 * Agregasi SQL di src/http/report-routes.ts.
 */

import { csvEscape } from '../catalog/catalog.js'
import {
	addDaysToDateKey,
	endOfJakartaDay,
	jakartaDateKey,
} from '../circulation/circulation.js'
import { ValidationError } from '../http/errors.js'

export interface DateRange {
	/** Tanggal Jakarta inklusif 'YYYY-MM-DD'. */
	from: string
	to: string
	/** Instant awal hari Jakarta `from` (UTC). */
	fromInstant: Date
	/** Instant akhir hari Jakarta `to` (UTC). */
	toInstant: Date
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/

function isValidDateKey(value: string): boolean {
	if (!DATE_KEY.test(value)) return false
	const [y, m, d] = value.split('-').map(Number)
	const date = new Date(Date.UTC(y as number, (m as number) - 1, d as number))
	return (
		date.getUTCFullYear() === y &&
		date.getUTCMonth() === (m as number) - 1 &&
		date.getUTCDate() === d
	)
}

/** Awal hari kalender Jakarta sebagai instant UTC. */
export function startOfJakartaDay(dateKey: string): Date {
	return new Date(
		endOfJakartaDay(addDaysToDateKey(dateKey, -1)).getTime() + 1000,
	)
}

/**
 * Rentang laporan dari query ?from=YYYY-MM-DD&to=YYYY-MM-DD.
 * Kosong = bulan berjalan Asia/Jakarta. Tanggal tidak sah atau
 * from sesudah to -> 400 dengan pesan jelas.
 */
export function parseDateRange(
	query: Record<string, unknown>,
	now = new Date(),
): DateRange {
	const today = jakartaDateKey(now)
	const monthStart = `${today.slice(0, 8)}01`
	const fromRaw = typeof query.from === 'string' ? query.from.trim() : ''
	const toRaw = typeof query.to === 'string' ? query.to.trim() : ''
	const from = fromRaw === '' ? monthStart : fromRaw
	const to = toRaw === '' ? today : toRaw
	if (!isValidDateKey(from)) {
		throw new ValidationError(`Tanggal dari tidak sah: ${fromRaw}`)
	}
	if (!isValidDateKey(to)) {
		throw new ValidationError(`Tanggal sampai tidak sah: ${toRaw}`)
	}
	if (from > to) {
		throw new ValidationError(
			`Rentang tanggal terbalik: dari ${from} sesudah sampai ${to}`,
		)
	}
	return {
		from,
		to,
		fromInstant: startOfJakartaDay(from),
		toInstant: endOfJakartaDay(to),
	}
}

/** CSV laporan: header + baris, escape mengikuti katalog. */
export function buildCsv(
	headers: readonly string[],
	rows: readonly (readonly (string | number | null)[])[],
): string {
	const lines = rows.map((row) => row.map(csvEscape).join(','))
	return [headers.join(','), ...lines].join('\n')
}

export interface FineRow {
	fineAmount: number | null
	finePaidAt: string | null
	fineWaivedAt: string | null
}

export interface FineSummary {
	/** Denda tercatat belum lunas/dibebaskan. */
	tertagihCount: number
	tertagihTotal: number
	lunasCount: number
	lunasTotal: number
	dibebaskanCount: number
	dibebaskanTotal: number
}

/** Ringkasan denda dari baris pinjaman kembali berdenda. */
export function summarizeFines(rows: readonly FineRow[]): FineSummary {
	const summary: FineSummary = {
		tertagihCount: 0,
		tertagihTotal: 0,
		lunasCount: 0,
		lunasTotal: 0,
		dibebaskanCount: 0,
		dibebaskanTotal: 0,
	}
	for (const row of rows) {
		const amount = row.fineAmount ?? 0
		if (amount < 1) continue
		if (row.finePaidAt !== null) {
			summary.lunasCount++
			summary.lunasTotal += amount
		} else if (row.fineWaivedAt !== null) {
			summary.dibebaskanCount++
			summary.dibebaskanTotal += amount
		} else {
			summary.tertagihCount++
			summary.tertagihTotal += amount
		}
	}
	return summary
}

export interface ClassCirculationRow {
	className: string
	borrowed: number
	returned: number
	overdue: number
}

/** Urutkan sirkulasi per kelas: pinjam terbanyak dulu, lalu nama. */
export function sortClassCirculation(
	rows: readonly ClassCirculationRow[],
): ClassCirculationRow[] {
	return rows
		.slice()
		.sort(
			(a, b) =>
				b.borrowed - a.borrowed || a.className.localeCompare(b.className),
		)
}
