/**
 * Pekerjaan berkala dalam aplikasi (0.5.0), pola segarkan nama
 * sekolah 0.2.0: interval server, idempoten, kegagalan satu
 * tugas tidak menjatuhkan server dan tidak menghentikan tugas
 * lain. Log hanya jumlah, tanpa nama/data pribadi.
 *
 * Tugas:
 * a. Lepas reservasi siap yang melewati ready_until ke antrean
 *    berikutnya atau kembali tersedia (transaksi per reservasi,
 *    baris dikunci FOR UPDATE seperti pembatalan 0.4.0).
 * b. Buat notifikasi jatuh tempo H-2..hari-H, terlambat, dan
 *    reservasi siap (INSERT IGNORE + dedup_key unik per hari).
 * c. Bersihkan sesi dan login_states kedaluwarsa.
 * d. Gulirkan term lokal mandiri yang sudah berakhir ke term
 *    kalender berikutnya (0.9.0, kelas+enrolmen disalin) supaya
 *    buku Paket tidak mati; term pusat tidak disentuh.
 * e. Batalkan reservasi menunggu/siap anggota nonaktif (0.9.0)
 *    supaya lulusan tidak menyumbat antrean.
 */

import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { reservationReadyUntil } from '../circulation/circulation.js'
import { cancelReservationsOfDeactivatedMembers } from '../circulation/service.js'
import type { DbPool } from '../db/pool.js'
import { ensureCurrentTermId } from '../local/members.js'
import {
	planNotifications,
	planReservationReleases,
} from '../notifications/notifications.js'

export const PERIODIC_INTERVAL_MS = 60 * 60 * 1000

export interface PeriodicResult {
	releasedReservations: number
	notificationsCreated: number
	sessionsCleaned: number
	loginStatesCleaned: number
	currentTermId: number
	cancelledDeactivatedReservations: number
	failures: string[]
}

async function releaseExpiredReservations(
	pool: DbPool,
	now: Date,
): Promise<number> {
	const [readyRows] = await pool.query<
		(RowDataPacket & {
			id: number
			book_id: number
			member_id: number
			ready_copy_id: number | null
			ready_until: Date | string | null
		})[]
	>(
		`SELECT id, book_id, member_id, ready_copy_id, ready_until
		 FROM reservations
		 WHERE status = 'siap' AND ready_until IS NOT NULL
		   AND ready_until < ?`,
		[now],
	)
	if (readyRows.length === 0) return 0
	const [waitingRows] = await pool.query<
		(RowDataPacket & {
			id: number
			book_id: number
			member_id: number
			reserved_at: Date | string
		})[]
	>(
		`SELECT r.id, r.book_id, r.member_id, r.reserved_at
		 FROM reservations r JOIN users u ON u.id = r.member_id
		 WHERE r.status = 'menunggu' AND u.status = 'active'
		 ORDER BY r.reserved_at, r.id`,
	)
	const releases = planReservationReleases({
		ready: readyRows.map((r) => ({
			id: r.id,
			bookId: r.book_id,
			memberId: r.member_id,
			readyCopyId: r.ready_copy_id,
			readyUntil: r.ready_until === null ? null : new Date(r.ready_until),
		})),
		waiting: waitingRows.map((r) => ({
			id: r.id,
			bookId: r.book_id,
			memberId: r.member_id,
			reservedAt: new Date(r.reserved_at),
		})),
		now,
	})
	let released = 0
	for (const release of releases) {
		const conn = await pool.getConnection()
		try {
			await conn.beginTransaction()
			// Kunci ulang di dalam transaksi: keadaan bisa berubah
			// sejak rencana dibuat (mis. baru saja diambil/dibatalkan).
			const [current] = await conn.query<
				(RowDataPacket & { status: string; ready_copy_id: number | null })[]
			>(
				'SELECT status, ready_copy_id FROM reservations WHERE id = ? FOR UPDATE',
				[release.expiredReservationId],
			)
			const row = current[0]
			if (
				row === undefined ||
				row.status !== 'siap' ||
				row.ready_copy_id !== release.copyId
			) {
				await conn.rollback()
				continue
			}
			await conn.query<ResultSetHeader>(
				"UPDATE reservations SET status = 'batal' WHERE id = ?",
				[release.expiredReservationId],
			)
			let handedOver = false
			if (release.nextReservationId !== null) {
				const [nextRows] = await conn.query<
					(RowDataPacket & { status: string })[]
				>('SELECT status FROM reservations WHERE id = ? FOR UPDATE', [
					release.nextReservationId,
				])
				if (nextRows[0]?.status === 'menunggu') {
					await conn.query<ResultSetHeader>(
						`UPDATE reservations SET status = 'siap',
						        ready_copy_id = ?, ready_until = ?
						 WHERE id = ?`,
						[
							release.copyId,
							reservationReadyUntil(now),
							release.nextReservationId,
						],
					)
					handedOver = true
				}
			}
			if (!handedOver) {
				await conn.query<ResultSetHeader>(
					`UPDATE copies SET status = 'tersedia'
					 WHERE id = ? AND status = 'direservasi'`,
					[release.copyId],
				)
			}
			await conn.commit()
			released++
		} catch (error) {
			await conn.rollback()
			throw error
		} finally {
			conn.release()
		}
	}
	return released
}

async function createNotifications(pool: DbPool, now: Date): Promise<number> {
	const [loanRows] = await pool.query<
		(RowDataPacket & {
			id: number
			member_id: number
			title: string
			due_at: Date | string
			status: string
		})[]
	>(
		`SELECT l.id, l.member_id, b.title, l.due_at, l.status
		 FROM loans l
		 JOIN copies cp ON cp.id = l.copy_id
		 JOIN books b ON b.id = cp.book_id
		 WHERE l.status = 'aktif'`,
	)
	const [reservationRows] = await pool.query<
		(RowDataPacket & {
			id: number
			member_id: number
			title: string
			status: string
			ready_until: Date | string | null
		})[]
	>(
		`SELECT r.id, r.member_id, b.title, r.status, r.ready_until
		 FROM reservations r JOIN books b ON b.id = r.book_id
		 WHERE r.status = 'siap'`,
	)
	const drafts = planNotifications({
		loans: loanRows.map((r) => ({
			id: r.id,
			memberId: r.member_id,
			title: r.title,
			dueAt: new Date(r.due_at),
			status: r.status,
		})),
		reservations: reservationRows.map((r) => ({
			id: r.id,
			memberId: r.member_id,
			title: r.title,
			status: r.status,
			readyUntil: r.ready_until === null ? null : new Date(r.ready_until),
		})),
		now,
	})
	let created = 0
	for (const draft of drafts) {
		const [result] = await pool.query<ResultSetHeader>(
			`INSERT IGNORE INTO notifications
				(user_id, type, title, body, loan_id, reservation_id, dedup_key)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[
				draft.userId,
				draft.type,
				draft.title,
				draft.body,
				draft.loanId,
				draft.reservationId,
				draft.dedupKey,
			],
		)
		created += result.affectedRows
	}
	return created
}

async function cleanupExpired(
	pool: DbPool,
	now: Date,
): Promise<{ sessions: number; loginStates: number }> {
	const [sessions] = await pool.query<ResultSetHeader>(
		'DELETE FROM sessions WHERE expires_at <= ?',
		[now],
	)
	const [loginStates] = await pool.query<ResultSetHeader>(
		'DELETE FROM login_states WHERE expires_at <= ?',
		[now],
	)
	return {
		sessions: sessions.affectedRows,
		loginStates: loginStates.affectedRows,
	}
}

/**
 * Jalankan semua tugas berkala sekali. Setiap tugas dibungkus
 * sendiri: gagal satu, yang lain tetap jalan; kegagalan dicatat
 * di hasil + log ringkas, tidak dilempar ke pemanggil interval.
 */
export async function runPeriodicJobs(
	pool: DbPool,
	now = new Date(),
): Promise<PeriodicResult> {
	const result: PeriodicResult = {
		releasedReservations: 0,
		notificationsCreated: 0,
		sessionsCleaned: 0,
		loginStatesCleaned: 0,
		currentTermId: 0,
		cancelledDeactivatedReservations: 0,
		failures: [],
	}
	const tasks: [string, () => Promise<void>][] = [
		[
			'lepas-reservasi',
			async () => {
				result.releasedReservations = await releaseExpiredReservations(
					pool,
					now,
				)
			},
		],
		[
			'notifikasi',
			async () => {
				result.notificationsCreated = await createNotifications(pool, now)
			},
		],
		[
			'term-mandiri',
			async () => {
				result.currentTermId = await ensureCurrentTermId(pool, now, {
					createIfMissing: false,
				})
			},
		],
		[
			'batalkan-reservasi-nonaktif',
			async () => {
				result.cancelledDeactivatedReservations =
					await cancelReservationsOfDeactivatedMembers(pool, now)
			},
		],
		[
			'bersihkan-sesi',
			async () => {
				const cleaned = await cleanupExpired(pool, now)
				result.sessionsCleaned = cleaned.sessions
				result.loginStatesCleaned = cleaned.loginStates
			},
		],
	]
	for (const [name, task] of tasks) {
		try {
			await task()
		} catch (error) {
			result.failures.push(name)
			console.error(
				`[berkala] tugas ${name} gagal:`,
				error instanceof Error ? error.message : error,
			)
		}
	}
	if (
		result.releasedReservations > 0 ||
		result.notificationsCreated > 0 ||
		result.sessionsCleaned > 0 ||
		result.loginStatesCleaned > 0 ||
		result.cancelledDeactivatedReservations > 0
	) {
		console.log(
			`[berkala] reservasi dilepas ${result.releasedReservations}, ` +
				`reservasi nonaktif dibatalkan ${result.cancelledDeactivatedReservations}, ` +
				`notifikasi baru ${result.notificationsCreated}, ` +
				`sesi dibersihkan ${result.sessionsCleaned}, ` +
				`login_states dibersihkan ${result.loginStatesCleaned}`,
		)
	}
	return result
}

/** Pasang interval berkala; jalan sekali saat server mulai. */
export function startPeriodicJobs(pool: DbPool): () => void {
	void runPeriodicJobs(pool)
	const timer = setInterval(() => {
		void runPeriodicJobs(pool)
	}, PERIODIC_INTERVAL_MS)
	timer.unref?.()
	return () => clearInterval(timer)
}
