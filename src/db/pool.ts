import mysql from 'mysql2/promise'
import type { AppConfig } from '../config.js'

export type DbPool = mysql.Pool

/**
 * Pool koneksi MariaDB. `timezone: 'Z'` memaku koneksi ke UTC:
 * semua instant disimpan UTC dan dirender Asia/Jakarta, supaya
 * proses WIB dan server UTC tidak menggeser waktu 7 jam diam-diam.
 */
export function createPool(config: AppConfig): DbPool {
	return mysql.createPool({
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
}
