/**
 * Logika murni notifikasi (0.5.0): merencanakan notifikasi
 * jatuh tempo H-2 s.d. hari-H, terlambat, dan reservasi siap,
 * dengan kunci dedup per hari kalender Asia/Jakarta. Tanpa DB
 * supaya bisa dites; penyimpanan INSERT IGNORE di
 * src/jobs/periodic.ts, rute di src/http/report-routes.ts.
 */

import {
	jakartaDateKey,
	jakartaDayDiff,
	overdueDays,
} from '../circulation/circulation.js'

export type NotificationType = 'jatuh_tempo' | 'terlambat' | 'reservasi_siap'

export interface NotificationDraft {
	userId: number
	type: NotificationType
	title: string
	body: string
	loanId: number | null
	reservationId: number | null
	dedupKey: string
}

export interface LoanNoticeInput {
	id: number
	memberId: number
	title: string
	dueAt: Date
	status: string
}

export interface ReservationNoticeInput {
	id: number
	memberId: number
	title: string
	status: string
	readyUntil: Date | null
}

function fmtDate(instant: Date): string {
	return instant.toLocaleDateString('id-ID', {
		day: 'numeric',
		month: 'long',
		year: 'numeric',
		timeZone: 'Asia/Jakarta',
	})
}

/**
 * Rencana notifikasi untuk `now`. Pinjaman aktif:
 * - jatuh tempo 2/1/0 hari lagi -> jatuh_tempo (satu per hari);
 * - sudah lewat jatuh tempo -> terlambat (satu per hari).
 * Reservasi berstatus siap dan belum melewati ready_until ->
 * reservasi_siap (satu per hari). Kunci dedup memuat tanggal
 * Jakarta hari ini, jadi pekerjaan berkala yang jalan berkali
 * sehari tidak menggandakan baris (INSERT IGNORE + unik).
 */
export function planNotifications(input: {
	loans: readonly LoanNoticeInput[]
	reservations: readonly ReservationNoticeInput[]
	now?: Date
}): NotificationDraft[] {
	const now = input.now ?? new Date()
	const today = jakartaDateKey(now)
	const drafts: NotificationDraft[] = []
	for (const loan of input.loans) {
		if (loan.status !== 'aktif') continue
		const daysLeft = jakartaDayDiff(now, loan.dueAt)
		if (daysLeft >= 0 && daysLeft <= 2) {
			const when =
				daysLeft === 0 ? 'hari ini' : daysLeft === 1 ? 'besok' : '2 hari lagi'
			drafts.push({
				userId: loan.memberId,
				type: 'jatuh_tempo',
				title: `Jatuh tempo ${when}: ${loan.title}`,
				body: `Buku "${loan.title}" jatuh tempo ${when} (${fmtDate(loan.dueAt)}). Kembalikan atau perpanjang di perpustakaan sebelum terlambat.`,
				loanId: loan.id,
				reservationId: null,
				dedupKey: `jatuh_tempo:loan:${loan.id}:${today}`,
			})
		} else if (daysLeft < 0) {
			const late = overdueDays(loan.dueAt, now)
			drafts.push({
				userId: loan.memberId,
				type: 'terlambat',
				title: `Terlambat ${late} hari: ${loan.title}`,
				body: `Buku "${loan.title}" sudah terlambat ${late} hari (jatuh tempo ${fmtDate(loan.dueAt)}). Segera kembalikan ke perpustakaan; denda berjalan sesuai jenis koleksi.`,
				loanId: loan.id,
				reservationId: null,
				dedupKey: `terlambat:loan:${loan.id}:${today}`,
			})
		}
	}
	for (const reservation of input.reservations) {
		if (reservation.status !== 'siap') continue
		if (
			reservation.readyUntil !== null &&
			reservation.readyUntil.getTime() < now.getTime()
		) {
			continue
		}
		const until =
			reservation.readyUntil === null
				? ''
				: ` Ambil sebelum ${fmtDate(reservation.readyUntil)}.`
		drafts.push({
			userId: reservation.memberId,
			type: 'reservasi_siap',
			title: `Reservasi siap: ${reservation.title}`,
			body: `Buku "${reservation.title}" yang Anda reservasi sudah siap diambil di perpustakaan.${until}`,
			loanId: null,
			reservationId: reservation.id,
			dedupKey: `reservasi_siap:reservation:${reservation.id}:${today}`,
		})
	}
	return drafts
}

/** Saring draft yang kuncinya belum ada (cermin INSERT IGNORE). */
export function dedupeDrafts(
	drafts: readonly NotificationDraft[],
	existingKeys: ReadonlySet<string>,
): NotificationDraft[] {
	const seen = new Set(existingKeys)
	const out: NotificationDraft[] = []
	for (const draft of drafts) {
		if (seen.has(draft.dedupKey)) continue
		seen.add(draft.dedupKey)
		out.push(draft)
	}
	return out
}

export interface ReadyReservation {
	id: number
	bookId: number
	memberId: number
	readyCopyId: number | null
	readyUntil: Date | null
}

export interface WaitingReservation {
	id: number
	bookId: number
	memberId: number
	reservedAt: Date
}

export interface ReservationRelease {
	expiredReservationId: number
	bookId: number
	copyId: number
	/** Reservasi menunggu berikutnya yang menerima eksemplar. */
	nextReservationId: number | null
	nextMemberId: number | null
}

/**
 * Rencana pelepasan reservasi siap yang melewati ready_until:
 * reservasi kedaluwarsa dibatalkan, eksemplarnya diteruskan ke
 * antrean menunggu pertama buku yang sama atau kembali tersedia
 * (nextReservationId null). Satu eksemplar hanya diteruskan
 * sekali walau ada beberapa reservasi siap kedaluwarsa.
 */
export function planReservationReleases(input: {
	ready: readonly ReadyReservation[]
	waiting: readonly WaitingReservation[]
	now?: Date
}): ReservationRelease[] {
	const now = input.now ?? new Date()
	const waitingByBook = new Map<number, WaitingReservation[]>()
	for (const w of input.waiting) {
		const list = waitingByBook.get(w.bookId) ?? []
		list.push(w)
		waitingByBook.set(w.bookId, list)
	}
	for (const list of waitingByBook.values()) {
		list.sort(
			(a, b) => a.reservedAt.getTime() - b.reservedAt.getTime() || a.id - b.id,
		)
	}
	const releases: ReservationRelease[] = []
	const usedCopies = new Set<number>()
	const claimedWaiting = new Set<number>()
	const expired = input.ready
		.filter(
			(r) =>
				r.readyCopyId !== null &&
				r.readyUntil !== null &&
				r.readyUntil.getTime() < now.getTime(),
		)
		.sort((a, b) => a.id - b.id)
	for (const r of expired) {
		const copyId = r.readyCopyId as number
		if (usedCopies.has(copyId)) continue
		usedCopies.add(copyId)
		const next = (waitingByBook.get(r.bookId) ?? []).find(
			(w) => !claimedWaiting.has(w.id) && w.memberId !== r.memberId,
		)
		if (next !== undefined) claimedWaiting.add(next.id)
		releases.push({
			expiredReservationId: r.id,
			bookId: r.bookId,
			copyId,
			nextReservationId: next?.id ?? null,
			nextMemberId: next?.memberId ?? null,
		})
	}
	return releases
}
