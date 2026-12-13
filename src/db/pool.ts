import mysql from 'mysql2/promise'
import type { AppConfig } from '../config.js'

export type DbPool = mysql.Pool

/**
 * Pool koneksi MariaDB, dipaku UTC di DUA sisi:
 *
 * 1. `timezone: 'Z'` — konversi sisi klien mysql2: string tanggal
 *    dari server dibaca sebagai UTC, Date JS ditulis sebagai UTC.
 * 2. `SET time_zone = '+00:00'` pada tiap koneksi baru — zona
 *    waktu SESI MariaDB. Tanpa ini sesi mengikuti zona server
 *    (Asia/Jakarta di VPS): kolom TIMESTAMP dikembalikan sebagai
 *    jam dinding Jakarta, lalu mysql2 membacanya sebagai UTC,
 *    sehingga API mengirim ISO +7 jam dan UI Jakarta menambah
 *    7 jam lagi (bug 0.5.1: sinkronisasi 22.35 WIB tampil
 *    05.35 keesokan hari). Sebaliknya Date JS yang ditulis
 *    sebagai string UTC ditafsirkan sesi Jakarta dan tersimpan
 *    7 jam lebih awal.
 *
 * Event 'connection' terbit sebelum koneksi diserahkan ke
 * pemanggil dan query SET masuk antrean perintah koneksi lebih
 * dulu, jadi tidak ada query aplikasi yang mendahuluinya.
 * Instant disimpan UTC, API mengirim ISO UTC, UI memformat
 * Asia/Jakarta sekali (src/time.ts).
 */
export function createPool(config: AppConfig): DbPool {
	const pool = mysql.createPool({
		host: config.dbHost,
		port: config.dbPort,
		user: config.dbUser,
		password: config.dbPassword,
		database: config.dbName,
		timezone: 'Z',
		waitForConnections: true,
		connectionLimit: 10,
		queueLimit: 0,
	})
	pool.on('connection', (connection) => {
		connection.query("SET time_zone = '+00:00'")
	})
	return pool
}
