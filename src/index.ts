import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GezyLoginClient } from './auth/gezylogin.js'
import { ensureSeedAdmin } from './auth/local.js'
import { SessionService } from './auth/sessions.js'
import { loadConfig, loadGezyLoginConfig } from './config.js'
import { createPool } from './db/pool.js'
import { createApiApp } from './http/api-routes.js'
import { createAuthApp } from './http/auth-routes.js'
import { startPeriodicJobs } from './jobs/periodic.js'
import { SCHOOL_NAME_TTL_MS, SchoolNameService } from './school/school-name.js'
import { SERVICE_VERSION, startServer } from './server.js'

const config = loadConfig()
const gezyloginConfig = loadGezyLoginConfig()
const pool = createPool(config)
const client = new GezyLoginClient(gezyloginConfig)
const sessions = new SessionService(pool, client, gezyloginConfig.sessionKey, {
	cookieSecure: gezyloginConfig.cookieSecure,
})
const schoolName = new SchoolNameService(pool, gezyloginConfig)
// Paket mandiri (0.7.0): instalasi baru tanpa pengguna sama
// sekali mendapat admin awal wajib ganti sandi. DB live yang
// sudah berisi pengguna tidak disentuh; migrasi belum jalan
// juga tidak menjatuhkan server.
void ensureSeedAdmin(pool).catch((error) => {
	console.error(
		'[standalone] seed admin awal gagal (migrasi 006 belum jalan?):',
		error instanceof Error ? error.message : error,
	)
})
// Nama sekolah pusat: segarkan saat awal server + berkala TTL 6 jam
// (selain saat sinkronisasi, sesudah login, dan dari pengalih
// aplikasi). Pusat gagal -> cache/bawaan, tidak pernah kosong.
void schoolName.refresh()
const schoolTimer = setInterval(() => {
	void schoolName.refresh()
}, SCHOOL_NAME_TTL_MS)
schoolTimer.unref?.()

const authApp = createAuthApp(pool, gezyloginConfig, client, sessions, {
	onLogin: () => schoolName.refresh().then(() => undefined),
	version: SERVICE_VERSION,
})
const apiApp = createApiApp(pool, {
	sessions,
	config: gezyloginConfig,
	schoolName,
})
const staticDir = join(dirname(fileURLToPath(import.meta.url)), '..')

// Pekerjaan berkala 0.5.0: lepas reservasi kedaluwarsa,
// notifikasi jatuh tempo/terlambat/reservasi siap, bersihkan
// sesi kedaluwarsa. Idempoten, kegagalan tidak menjatuhkan server.
startPeriodicJobs(pool)

startServer(config, pool, authApp, { staticDir, apiApp })
