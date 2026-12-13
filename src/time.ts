/**
 * Konvensi waktu Gezy-Perpus: instant disimpan UTC di MariaDB
 * (sesi pool dipaku time_zone '+00:00', lihat src/db/pool.ts),
 * API mengirim ISO UTC, tampilan memformat Asia/Jakarta SEKALI
 * lewat pemformat di berkas ini (dan padanannya di index.html).
 * Jangan menambah offset manual di lapisan mana pun — itu yang
 * membuat waktu sinkronisasi tampil +7 jam pada 0.5.1.
 */

const JAKARTA = 'Asia/Jakarta'

/** "13/12/2026, 22.35.37" untuk instant UTC 2026-12-13T15:35:37Z. */
export function formatJakartaDateTime(instant: Date): string {
	return instant.toLocaleString('id-ID', { timeZone: JAKARTA })
}

/** Tanggal kalender Jakarta, mis. "20 Des 2026". */
export function formatJakartaDate(instant: Date): string {
	return instant.toLocaleDateString('id-ID', {
		day: 'numeric',
		month: 'short',
		year: 'numeric',
		timeZone: JAKARTA,
	})
}
