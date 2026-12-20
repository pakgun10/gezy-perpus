/**
 * Konfigurasi aplikasi, divalidasi saat startup (fail-fast).
 * Semua nilai dari environment; kata sandi/secret tidak pernah
 * dicatat di log atau pesan galat.
 */

export interface AppConfig {
	readonly port: number
	readonly dbHost: string
	readonly dbPort: number
	readonly dbUser: string
	readonly dbPassword: string
	readonly dbName: string
}

const REQUIRED_VARS = [
	'PORT',
	'DB_HOST',
	'DB_PORT',
	'DB_USER',
	'DB_PASSWORD',
	'DB_NAME',
] as const

function parsePort(name: string, raw: string): number {
	const value = Number(raw)
	if (!Number.isInteger(value) || value < 1 || value > 65535) {
		throw new Error(
			`Invalid ${name}: expected a TCP port number, got ${JSON.stringify(raw)}`,
		)
	}
	return value
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
	const missing = REQUIRED_VARS.filter((name) => {
		const value = env[name]
		return value === undefined || value.trim() === ''
	})
	if (missing.length > 0) {
		throw new Error(
			`Missing required environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill in the values.`,
		)
	}
	return {
		port: parsePort('PORT', env.PORT as string),
		dbHost: env.DB_HOST as string,
		dbPort: parsePort('DB_PORT', env.DB_PORT as string),
		dbUser: env.DB_USER as string,
		dbPassword: env.DB_PASSWORD as string,
		dbName: env.DB_NAME as string,
	}
}

/**
 * Konfigurasi GezyLogin (OIDC). Klien `perpus` mulai sebagai public
 * client + PKCE; bila GEZYLOGIN_CLIENT_SECRET terisi (env saja,
 * tidak pernah di-commit) klien menjadi confidential dan
 * sinkronisasi Directory tersedia (0.2.0). Tanpa secret SSO tetap
 * jalan dengan PKCE saja.
 *
 * sessionKey mengenkripsi token di tabel sessions (AES-256-GCM);
 * wajib base64 tepat 32 byte, startup gagal bila tidak ada.
 */
export interface GezyLoginConfig {
	/**
	 * false = mode mandiri (0.7.0): sekolah tanpa GezyLogin.
	 * Terdeteksi dari konfigurasi GezyLogin yang dikosongkan
	 * eksplisit di .env — GEZYLOGIN_ISSUER= (hadir tetapi kosong)
	 * atau GEZYLOGIN_ENABLED=false. Env yang tidak ditulis sama
	 * sekali tetap memakai kontrak SMPN 1 Punggur (mode
	 * terintegrasi, perilaku lama tidak berubah). Mode mandiri:
	 * tombol SSO, sinkronisasi, dan pengalih aplikasi
	 * disembunyikan; login lokal + CRUD anggota/kelas yang jalan.
	 */
	readonly integrated: boolean
	readonly issuer: string
	readonly clientId: string
	readonly clientSecret: string
	readonly directoryBaseUrl: string
	readonly redirectUri: string
	readonly authorizeUrl: string
	readonly tokenUrl: string
	readonly userinfoUrl: string
	readonly verifyUrl: string
	readonly revokeUrl: string
	readonly sessionKey: Buffer
	readonly cookieSecure: boolean
}

export const GEZYLOGIN_CONTRACT = {
	issuer: 'https://sso.pakgun.web.id',
	clientId: 'perpus',
	redirectUri: 'https://perpus.pakgun.web.id/auth/callback',
} as const

function parseSessionKey(raw: string | undefined): Buffer {
	if (raw === undefined || raw.trim() === '') {
		throw new Error(
			'Missing required environment variable: SESSION_KEY. Generate a 32-byte base64 key and set it in .env (see .env.example).',
		)
	}
	const key = Buffer.from(raw.trim(), 'base64')
	if (key.length !== 32) {
		throw new Error('Invalid SESSION_KEY: expected base64 of exactly 32 bytes.')
	}
	return key
}

export function loadGezyLoginConfig(
	env: NodeJS.ProcessEnv = process.env,
): GezyLoginConfig {
	// Mode mandiri: issuer dikosongkan eksplisit atau
	// GEZYLOGIN_ENABLED=false. Keduanya tidak pernah terjadi di
	// instalasi terintegrasi yang .env-nya terisi/tidak menulis
	// variabel itu, jadi perilaku lama utuh.
	const integrated = !(
		env.GEZYLOGIN_ENABLED?.trim().toLowerCase() === 'false' ||
		(env.GEZYLOGIN_ISSUER !== undefined && env.GEZYLOGIN_ISSUER.trim() === '')
	)
	const issuer = integrated
		? env.GEZYLOGIN_ISSUER?.trim() || GEZYLOGIN_CONTRACT.issuer
		: ''
	const clientId = integrated
		? env.GEZYLOGIN_CLIENT_ID?.trim() || GEZYLOGIN_CONTRACT.clientId
		: ''
	const redirectUri = integrated
		? env.GEZYLOGIN_REDIRECT_URI?.trim() || GEZYLOGIN_CONTRACT.redirectUri
		: ''
	return {
		integrated,
		issuer,
		clientId,
		clientSecret: env.GEZYLOGIN_CLIENT_SECRET?.trim() ?? '',
		directoryBaseUrl: env.GEZYLOGIN_DIRECTORY_BASE_URL?.trim() || issuer,
		redirectUri,
		authorizeUrl:
			env.GEZYLOGIN_AUTHORIZE_URL?.trim() || `${issuer}/oauth/authorize`,
		tokenUrl: env.GEZYLOGIN_TOKEN_URL?.trim() || `${issuer}/oauth/token`,
		userinfoUrl:
			env.GEZYLOGIN_USERINFO_URL?.trim() || `${issuer}/oauth/userinfo`,
		verifyUrl: env.GEZYLOGIN_VERIFY_URL?.trim() || `${issuer}/oauth/verify`,
		revokeUrl: env.GEZYLOGIN_REVOKE_URL?.trim() || `${issuer}/oauth/revoke`,
		sessionKey: parseSessionKey(env.SESSION_KEY),
		cookieSecure: env.COOKIE_SECURE?.trim().toLowerCase() !== 'false',
	}
}
