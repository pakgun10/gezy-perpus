import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool } from 'mysql2/promise'

export interface MigrationResult {
	applied: number
	appliedFiles: string[]
}

/**
 * Jalankan migrasi tertunda dari migrationsDir, urut nama berkas
 * (001_*.sql, 002_*.sql, ...). Berkas yang sudah jalan dicatat di
 * schema_migrations, jadi runner aman dijalankan berulang. Tiap
 * berkas dalam transaksinya sendiri; gagal = rollback berkas itu.
 * Catatan: DDL MariaDB commit implisit, jadi idempotensi berkas
 * migrasi (CREATE TABLE IF NOT EXISTS dll) tetap penting.
 */
export async function runMigrations(
	pool: Pool,
	migrationsDir: string,
): Promise<MigrationResult> {
	await pool.query(
		`CREATE TABLE IF NOT EXISTS schema_migrations (
			filename VARCHAR(255) NOT NULL PRIMARY KEY,
			applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
	)
	const [rows] = await pool.query('SELECT filename FROM schema_migrations')
	const applied = new Set(
		(rows as { filename: string }[]).map((r) => r.filename),
	)
	const files = (await readdir(migrationsDir))
		.filter((f) => f.endsWith('.sql'))
		.sort()
	const appliedFiles: string[] = []
	for (const file of files) {
		if (applied.has(file)) continue
		const sql = await readFile(join(migrationsDir, file), 'utf8')
		const connection = await pool.getConnection()
		try {
			await connection.beginTransaction()
			const statements = sql
				.split(/;\s*\n/)
				.map((s) => s.trim())
				.filter((s) => s.length > 0)
			for (const statement of statements) {
				await connection.query(statement)
			}
			await connection.query(
				'INSERT INTO schema_migrations (filename) VALUES (?)',
				[file],
			)
			await connection.commit()
			appliedFiles.push(file)
		} catch (error) {
			await connection.rollback()
			throw new Error(
				`Migration ${file} failed and was rolled back: ${(error as Error).message}`,
			)
		} finally {
			connection.release()
		}
	}
	return { applied: appliedFiles.length, appliedFiles }
}

if (import.meta.main) {
	const { loadConfig } = await import('../config.js')
	const { createPool } = await import('./pool.js')
	const { dirname } = await import('node:path')
	const { fileURLToPath } = await import('node:url')
	const migrationsDir = join(
		dirname(fileURLToPath(import.meta.url)),
		'..',
		'..',
		'migrations',
	)
	const pool = createPool(loadConfig())
	try {
		const result = await runMigrations(pool, migrationsDir)
		if (result.applied === 0) {
			console.log('Migrations: nothing to apply, database is up to date.')
		} else {
			console.log(
				`Migrations: applied ${result.applied}: ${result.appliedFiles.join(', ')}`,
			)
		}
	} finally {
		await pool.end()
	}
}
