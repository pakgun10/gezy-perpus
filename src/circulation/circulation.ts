/**
 * Logika murni sirkulasi (0.4.0): jatuh tempo, kuota per jenis,
 * denda snapshot, perpanjangan, antrean reservasi. Tanpa DB
 * supaya bisa dites unit; transaksi di src/circulation/service.ts
 * dan rute di src/http/circulation-routes.ts.
 *
 * Keputusan owner 2026-12-13 yang mengikat:
 * - aturan per jenis koleksi (Umum 7/14 hari kuota 2/5 denda
 *   Rp1.000 perpanjang 1x; Paket akhir semester kuota 15 denda
 *   Rp0 tanpa perpanjangan — angka hidup di collection_types,
 *   bukan di kode ini);
 * - kuota dihitung per jenis: 15 paket + 2 umum bersamaan sah;
 * - denda adalah snapshot saat dipinjam;
 * - denda/batas perpanjangan diubah petugas/admin di Pengaturan.
 *
 * Kalender Asia/Jakarta (WIB, UTC+7 tetap, tanpa DST): jatuh
 * tempo adalah akhir hari kalender Jakarta pada tanggal jatuh
 * tempo, denda dihitung per hari kalender Jakarta yang lewat.
 * Instant disimpan UTC (pool timezone 'Z').
 */

import type { Role } from '../auth/gezylogin.js'
import { ConflictError, ValidationError } from '../http/errors.js'

export interface CollectionRule {
	readonly id: number
	readonly code: string
	readonly name: string
	readonly loanDaysStudent: number | null
	readonly loanDaysStaff: number | null
	readonly loanUntilTermEnd: boolean
	readonly quotaStudent: number
	readonly quotaStaff: number
	readonly finePerDay: number
	readonly maxRenewals: number
	readonly isActive: boolean
}

const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/** Kunci tanggal kalender Jakarta 'YYYY-MM-DD' untuk sebuah instant. */
export function jakartaDateKey(instant: Date): string {
	return new Date(instant.getTime() + JAKARTA_OFFSET_MS)
		.toISOString()
		.slice(0, 10)
}

function dateKeyToUtcMs(dateKey: string): number {
	const [y, m, d] = dateKey.split('-').map(Number)
	return Date.UTC(y as number, (m as number) - 1, d as number)
}

export function addDaysToDateKey(dateKey: string, days: number): string {
	return new Date(dateKeyToUtcMs(dateKey) + days * DAY_MS)
		.toISOString()
		.slice(0, 10)
}

/** Akhir hari kalender Jakarta (23:59:59 WIB) sebagai instant UTC. */
export function endOfJakartaDay(dateKey: string): Date {
	return new Date(dateKeyToUtcMs(dateKey) + DAY_MS - 1000 - JAKARTA_OFFSET_MS)
}

/** Selisih hari kalender Jakarta: positif bila `at` sesudah `from`. */
export function jakartaDayDiff(from: Date, at: Date): number {
	return Math.round(
		(dateKeyToUtcMs(jakartaDateKey(at)) -
			dateKeyToUtcMs(jakartaDateKey(from))) /
			DAY_MS,
	)
}

export function isStudentRole(role: Role): boolean {
	return role === 'murid'
}

export function loanDaysFor(rule: CollectionRule, role: Role): number | null {
	return isStudentRole(role) ? rule.loanDaysStudent : rule.loanDaysStaff
}

export function quotaFor(rule: CollectionRule, role: Role): number {
	return isStudentRole(role) ? rule.quotaStudent : rule.quotaStaff
}

/**
 * Jatuh tempo pinjaman baru. Jenis akhir-semester memakai tanggal
 * akhir term aktif (`termEndsOn` 'YYYY-MM-DD' dari tabel terms);
 * tanpa term aktif galatnya jelas, bukan jatuh tempo tebakan.
 */
export function computeDueAt(input: {
	now: Date
	role: Role
	rule: CollectionRule
	termEndsOn: string | null
}): Date {
	const { now, role, rule, termEndsOn } = input
	if (rule.loanUntilTermEnd) {
		if (termEndsOn === null) {
			throw new ConflictError(
				`Jenis ${rule.name} jatuh tempo akhir semester, tetapi periode aktif tidak ditemukan. Jalankan sinkronisasi Directory dulu.`,
			)
		}
		const due = endOfJakartaDay(termEndsOn)
		if (due.getTime() <= now.getTime()) {
			throw new ConflictError(
				`Periode aktif sudah berakhir (${termEndsOn}); pinjaman ${rule.name} menunggu periode berikutnya tersinkronisasi.`,
			)
		}
		return due
	}
	const days = loanDaysFor(rule, role)
	if (days === null || days < 1) {
		throw new ConflictError(
			`Lama pinjam jenis ${rule.name} belum diatur; perbaiki di Pengaturan jenis koleksi.`,
		)
	}
	return endOfJakartaDay(addDaysToDateKey(jakartaDateKey(now), days))
}

/**
 * Kuota per jenis: pinjaman aktif anggota pada jenis yang sama.
 * Jenis lain tidak ikut menghitung (15 paket + 2 umum sah).
 */
export function assertQuota(input: {
	rule: CollectionRule
	role: Role
	activeLoansOfType: number
}): void {
	const quota = quotaFor(input.rule, input.role)
	if (quota < 1) {
		throw new ConflictError(
			`Jenis ${input.rule.name} kuotanya 0 untuk peran ${input.role}: tidak boleh dipinjam pulang.`,
		)
	}
	if (input.activeLoansOfType >= quota) {
		throw new ConflictError(
			`Kuota jenis ${input.rule.name} penuh: ${input.activeLoansOfType} dari ${quota} buku sedang dipinjam. Kembalikan dulu salah satu.`,
		)
	}
}

/** Hari terlambat kalender Jakarta; tepat waktu/lebih awal = 0. */
export function overdueDays(dueAt: Date, at: Date): number {
	return Math.max(0, jakartaDayDiff(dueAt, at))
}

/**
 * Denda = hari terlambat x snapshot saat dipinjam. Snapshot Rp0
 * tetap Rp0 walau aturan jenis berubah sesudahnya.
 */
export function computeFine(input: {
	dueAt: Date
	returnedAt: Date
	finePerDaySnapshot: number
}): { overdueDays: number; fineAmount: number } {
	const days = overdueDays(input.dueAt, input.returnedAt)
	return { overdueDays: days, fineAmount: days * input.finePerDaySnapshot }
}

export interface RenewalCheck {
	readonly ok: boolean
	readonly reason: string | null
}

/**
 * Perpanjangan sah hanya bila: belum melewati batas jenis, belum
 * terlambat, dan tidak ada antrean reservasi menunggu untuk buku
 * itu (yang mengantre berhak atas eksemplar berikutnya).
 */
export function checkRenewal(input: {
	rule: CollectionRule
	renewalsUsed: number
	dueAt: Date
	now: Date
	hasWaitingReservation: boolean
}): RenewalCheck {
	if (input.rule.maxRenewals < 1) {
		return {
			ok: false,
			reason: `Jenis ${input.rule.name} tidak bisa diperpanjang.`,
		}
	}
	if (input.renewalsUsed >= input.rule.maxRenewals) {
		return {
			ok: false,
			reason: `Batas perpanjangan jenis ${input.rule.name} (${input.rule.maxRenewals}x) sudah habis.`,
		}
	}
	if (overdueDays(input.dueAt, input.now) > 0) {
		return {
			ok: false,
			reason:
				'Pinjaman sudah terlambat; kembalikan dulu, tidak bisa diperpanjang.',
		}
	}
	if (input.hasWaitingReservation) {
		return {
			ok: false,
			reason:
				'Ada anggota lain mengantre reservasi buku ini; tidak bisa diperpanjang.',
		}
	}
	return { ok: true, reason: null }
}

/**
 * Jatuh tempo sesudah perpanjangan: tanggal jatuh tempo lama
 * ditambah lama pinjam jenis untuk peran peminjam.
 */
export function computeRenewedDueAt(input: {
	dueAt: Date
	role: Role
	rule: CollectionRule
	termEndsOn: string | null
}): Date {
	if (input.rule.loanUntilTermEnd) {
		// Paket maks perpanjangan 0; bila petugas mengubahnya,
		// jatuh tempo tetap akhir semester aktif.
		return computeDueAt({
			now: input.dueAt,
			role: input.role,
			rule: input.rule,
			termEndsOn: input.termEndsOn,
		})
	}
	const days = loanDaysFor(input.rule, input.role)
	if (days === null || days < 1) {
		throw new ConflictError(
			`Lama pinjam jenis ${input.rule.name} belum diatur; perbaiki di Pengaturan jenis koleksi.`,
		)
	}
	return endOfJakartaDay(addDaysToDateKey(jakartaDateKey(input.dueAt), days))
}

/** Batas ambil reservasi siap: 2 hari kalender Jakarta dari sekarang. */
export function reservationReadyUntil(now: Date): Date {
	return endOfJakartaDay(addDaysToDateKey(jakartaDateKey(now), 2))
}

export interface QueueEntry {
	readonly id: number
	readonly memberId: number
	readonly status: string
	readonly reservedAt: Date
}

/** Antrean menunggu terurut reserved_at lalu id (yang duluan, duluan). */
export function waitingQueue<T extends QueueEntry>(entries: readonly T[]): T[] {
	return entries
		.filter((e) => e.status === 'menunggu')
		.slice()
		.sort(
			(a, b) => a.reservedAt.getTime() - b.reservedAt.getTime() || a.id - b.id,
		)
}

export function nextInQueue<T extends QueueEntry>(
	entries: readonly T[],
): T | null {
	return waitingQueue(entries)[0] ?? null
}

/** Posisi 1-based anggota dalam antrean menunggu; null bila tidak mengantre. */
export function queuePosition(
	entries: readonly QueueEntry[],
	memberId: number,
): number | null {
	const queue = waitingQueue(entries)
	const index = queue.findIndex((e) => e.memberId === memberId)
	return index === -1 ? null : index + 1
}

// --- Validasi masukan -------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface BorrowInput {
	barcode: string
	memberId: number | null
	username: string | null
}

export function validateBorrow(body: unknown): BorrowInput {
	if (!isRecord(body)) throw new ValidationError('Isi pinjaman tidak sah')
	const barcode = typeof body.barcode === 'string' ? body.barcode.trim() : ''
	if (barcode === '' || /\s/.test(barcode)) {
		throw new ValidationError('Barcode eksemplar wajib diisi tanpa spasi')
	}
	const memberIdRaw = body.memberId
	const memberId =
		typeof memberIdRaw === 'number' ||
		(typeof memberIdRaw === 'string' && memberIdRaw.trim() !== '')
			? Number(memberIdRaw)
			: null
	if (memberId !== null && (!Number.isInteger(memberId) || memberId < 1)) {
		throw new ValidationError('Id anggota tidak sah')
	}
	const username =
		typeof body.username === 'string' && body.username.trim() !== ''
			? body.username.trim()
			: null
	if (memberId === null && username === null) {
		throw new ValidationError(
			'Anggota wajib dipilih (memberId atau username NIS/NIP)',
		)
	}
	return { barcode, memberId, username }
}

export function validateBarcode(body: unknown): string {
	if (!isRecord(body)) throw new ValidationError('Isi permintaan tidak sah')
	const barcode = typeof body.barcode === 'string' ? body.barcode.trim() : ''
	if (barcode === '' || /\s/.test(barcode)) {
		throw new ValidationError('Barcode eksemplar wajib diisi tanpa spasi')
	}
	return barcode
}

export function validateReservation(body: unknown): { bookId: number } {
	if (!isRecord(body)) throw new ValidationError('Isi reservasi tidak sah')
	const bookId = Number(body.bookId)
	if (!Number.isInteger(bookId) || bookId < 1) {
		throw new ValidationError('Id buku tidak sah')
	}
	return { bookId }
}

/** Membebaskan denda wajib beralasan tertulis (jejak audit). */
export function validateWaiveNote(body: unknown): string {
	const note =
		isRecord(body) && typeof body.note === 'string' ? body.note.trim() : ''
	if (note === '' || note.length > 255) {
		throw new ValidationError(
			'Alasan membebaskan denda wajib diisi (maks 255 karakter)',
		)
	}
	return note
}
