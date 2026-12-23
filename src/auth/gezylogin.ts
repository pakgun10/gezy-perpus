/**
 * Klien OIDC GezyLogin untuk Gezy-Perpus.
 *
 * Authorization code + PKCE S256. Klien boleh public (tanpa secret)
 * atau confidential: bila GEZYLOGIN_CLIENT_SECRET terisi, secret
 * dikirim pada setiap grant token. Secret hanya dari env dan tidak
 * pernah dicatat.
 *
 * Model kepercayaan (kontrak tidak punya endpoint JWKS): token
 * datang langsung dari endpoint token pusat lewat TLS; payload
 * id_token dicek lokal untuk iss/aud/exp/nonce, tanda tangannya
 * tidak diverifikasi di sini. Nonce diverifikasi hanya bila pusat
 * mengirimnya — GezyLogin tidak menggemakan nonce (terbukti di
 * GezyKBM 2026-12-06); login tetap terikat state + PKCE, dan nonce
 * yang ada tetapi salah tetap ditolak.
 */

import { createHash, randomBytes } from 'node:crypto'
import type { GezyLoginConfig } from '../config.js'

export type Role = 'admin' | 'petugas' | 'guru' | 'murid'

export class GezyLoginError extends Error {
	readonly status?: number
	constructor(message: string, status?: number) {
		super(message)
		this.status = status
	}
}

export class GezyLoginNetworkError extends GezyLoginError {}

export interface GezyLoginClaims {
	readonly sub: string
	readonly name: string
	readonly username?: string
	readonly roles: readonly string[]
	readonly school?: string
	/**
	 * Klaim foto profil (0.10.0, kontrak GezyLogin 1.51.0 §7i):
	 * URL absolut berkas foto Directory atau null bila belum
	 * berfoto. undefined = klaim tidak dikirim (GezyLogin lama).
	 * Bukan URL publik <img> — lihat src/users/photo.ts.
	 */
	readonly picture?: string | null
	/** ISO waktu foto terakhir diganti/dihapus; null bila belum pernah. */
	readonly pictureUpdatedAt?: string | null
}

export interface GezyLoginTokens {
	readonly accessToken: string
	readonly idToken: string
	readonly refreshToken: string | null
	readonly expiresIn: number
}

function base64url(data: Buffer): string {
	return data
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/g, '')
}

export function randomTokenString(): string {
	return base64url(randomBytes(32))
}

export interface PkcePair {
	readonly verifier: string
	readonly challenge: string
}

export function pkceChallenge(verifier: string): string {
	return base64url(createHash('sha256').update(verifier, 'ascii').digest())
}

export function createPkcePair(): PkcePair {
	const verifier = base64url(randomBytes(32))
	return { verifier, challenge: pkceChallenge(verifier) }
}

export function buildAuthorizeUrl(
	config: GezyLoginConfig,
	state: string,
	nonce: string,
	challenge: string,
): string {
	const url = new URL(config.authorizeUrl)
	url.searchParams.set('response_type', 'code')
	url.searchParams.set('client_id', config.clientId)
	url.searchParams.set('redirect_uri', config.redirectUri)
	url.searchParams.set('scope', 'openid')
	url.searchParams.set('state', state)
	url.searchParams.set('nonce', nonce)
	url.searchParams.set('code_challenge', challenge)
	url.searchParams.set('code_challenge_method', 'S256')
	return url.toString()
}

export function decodeJwtPayload(
	token: string,
): Record<string, unknown> | null {
	const parts = token.split('.')
	if (parts.length !== 3) return null
	try {
		const parsed: unknown = JSON.parse(
			Buffer.from(parts[1] as string, 'base64url').toString('utf8'),
		)
		if (typeof parsed !== 'object' || parsed === null) return null
		return parsed as Record<string, unknown>
	} catch {
		return null
	}
}

export function verifyIdTokenClaims(
	payload: Record<string, unknown>,
	config: GezyLoginConfig,
	nonce: string,
	nowMs: number = Date.now(),
): void {
	if (payload.iss !== config.issuer) {
		throw new GezyLoginError('id_token issuer does not match the contract')
	}
	if (payload.aud !== config.clientId) {
		throw new GezyLoginError('id_token audience does not match the client')
	}
	const tokenNonce = payload.nonce
	if (tokenNonce !== undefined && tokenNonce !== null) {
		if (typeof tokenNonce !== 'string' || tokenNonce !== nonce) {
			throw new GezyLoginError('id_token nonce does not match the login')
		}
	}
	const exp = payload.exp
	if (typeof exp !== 'number' || exp * 1000 <= nowMs) {
		throw new GezyLoginError('id_token is expired')
	}
}

/**
 * Peran pusat -> peran lokal perpustakaan. Ketat: nilai tak dikenal
 * (termasuk ortu) menolak seluruh klaim, tidak ditebak. Peran
 * petugas tidak ada di pusat; itu penetapan lokal admin
 * (role_override), bukan hasil pemetaan ini. Bila beberapa peran
 * dikenal hadir, yang tertinggi menang.
 *
 * Pengecualian toleran (0.8.0): "app_admin" ikut terkirim di klaim
 * tetapi tidak memberi peran lokal sendiri — app_admin berlingkup
 * Gezy-Perpus tiba sebagai "admin" efektif dari pusat (GezyLogin
 * 1.46.0), jadi menolaknya akan menggagalkan login orang yang
 * justru ditempatkan.
 *
 * "kepala_sekolah"/"pengawas" (0.9.6, keputusan Pak Gun 23 Des
 * 2026): pengawas boleh masuk Gezy-Perpus sebagai guru. Pengawas
 * di pusat memang berdiri sendiri tanpa peran guru, jadi flag
 * pemantau ini kini memetakan ke guru — termasuk kepala sekolah
 * murni tanpa rangkap guru (pola GezyAsko/GezyRaport). Sebelumnya
 * keduanya hanya ditoleransi sebagai pendamping dan pengawas
 * murni ditolak "no known role" sesudah SSO pusat berhasil.
 */
// Peran pusat yang dikenal tetapi tidak memberi peran lokal
// Gezy-Perpus: ditoleransi sebagai pendamping (guru merangkap TU
// tetap masuk sebagai guru), berdiri sendiri ditolak berpesan
// jelas di bawah. Nilai di luar daftar peran pusat tetap menolak
// seluruh klaim — tidak ditebak.
const TOLERATED_CENTRAL_FLAGS: ReadonlySet<string> = new Set([
	'app_admin',
	'staff',
	'tu',
	'ortu',
])

export function mapGezyLoginRoles(roles: readonly string[]): Role {
	const known = new Set<string>()
	for (const role of roles) {
		if (
			role === 'admin' ||
			role === 'superadmin' ||
			role === 'guru' ||
			role === 'murid'
		) {
			known.add(role)
		} else if (role === 'kepala_sekolah' || role === 'pengawas') {
			known.add('guru')
		} else if (TOLERATED_CENTRAL_FLAGS.has(role)) {
			// Flag pusat: dikenal, tetapi bukan peran lokal.
		} else {
			throw new GezyLoginError(
				`Peran pusat "${role}" tidak dikenal Gezy-Perpus. Hubungi admin bila Anda merasa seharusnya bisa masuk.`,
			)
		}
	}
	if (known.has('admin') || known.has('superadmin')) return 'admin'
	if (known.has('guru')) return 'guru'
	if (known.has('murid')) return 'murid'
	throw new GezyLoginError(
		'Akun pusat Anda belum punya peran yang bisa memakai Gezy-Perpus. Hubungi admin bila Anda merasa seharusnya bisa masuk.',
	)
}

/**
 * Peran lokal efektif pengguna tertaut pusat (0.8.0, pola pilot
 * GezyPiket 1.14.0): peran admin efektif dari pusat — termasuk
 * app_admin berlingkup Gezy-Perpus — selalu menang, naik jadi admin
 * walau ada penetapan lokal. Selain itu penetapan lokal
 * (role_override, mis. flag petugas) dipertahankan: lingkup dicabut
 * -> turun kembali ke peran lokal yang dipin (overrideRole), bukan
 * hilang. Baris lama sebelum kolom pin ada: peran lokal saat ini
 * yang dipakai, kecuali sedang admin titipan (pin tak diketahui ->
 * peran pusat).
 */
export function effectiveLocalRole(
	centralRole: 'admin' | 'guru' | 'murid',
	roleOverride: boolean,
	overrideRole: Role | null,
	currentRole: Role,
): Role {
	if (centralRole === 'admin') return 'admin'
	if (roleOverride) {
		if (overrideRole !== null) return overrideRole
		return currentRole === 'admin' ? centralRole : currentRole
	}
	return centralRole
}

function asStringRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return null
	}
	return value as Record<string, unknown>
}

function parseClaims(value: unknown): GezyLoginClaims {
	const body = asStringRecord(value)
	if (body === null) {
		throw new GezyLoginError('userinfo response is not a JSON object')
	}
	const { sub, name, roles, username, school, picture } = body
	const pictureUpdatedAt = body.picture_updated_at
	if (typeof sub !== 'string' || sub === '') {
		throw new GezyLoginError('userinfo response has no sub claim')
	}
	if (typeof name !== 'string' || name === '') {
		throw new GezyLoginError('userinfo response has no name claim')
	}
	if (!Array.isArray(roles) || roles.some((r) => typeof r !== 'string')) {
		throw new GezyLoginError('userinfo response has no roles claim')
	}
	return {
		sub,
		name,
		username: typeof username === 'string' ? username : undefined,
		roles: roles as string[],
		school: typeof school === 'string' ? school : undefined,
		picture:
			typeof picture === 'string'
				? picture
				: picture === null
					? null
					: undefined,
		pictureUpdatedAt:
			typeof pictureUpdatedAt === 'string' ? pictureUpdatedAt : null,
	}
}

function parseTokens(value: unknown): GezyLoginTokens {
	const body = asStringRecord(value)
	if (body === null) {
		throw new GezyLoginError('token response is not a JSON object')
	}
	const accessToken = body.access_token
	const idToken = body.id_token
	const expiresIn = body.expires_in
	if (typeof accessToken !== 'string' || accessToken === '') {
		throw new GezyLoginError('token response has no access_token')
	}
	if (typeof idToken !== 'string' || idToken === '') {
		throw new GezyLoginError('token response has no id_token')
	}
	if (typeof expiresIn !== 'number' || expiresIn <= 0) {
		throw new GezyLoginError('token response has no valid expires_in')
	}
	const refreshToken = body.refresh_token
	return {
		accessToken,
		idToken,
		refreshToken:
			typeof refreshToken === 'string' && refreshToken !== ''
				? refreshToken
				: null,
		expiresIn,
	}
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

export class GezyLoginClient {
	private readonly config: GezyLoginConfig
	private readonly fetchFn: FetchFn

	constructor(config: GezyLoginConfig, fetchFn: FetchFn = fetch) {
		this.config = config
		this.fetchFn = fetchFn
	}

	async exchangeCode(code: string, verifier: string): Promise<GezyLoginTokens> {
		const body = new URLSearchParams({
			grant_type: 'authorization_code',
			code,
			redirect_uri: this.config.redirectUri,
			client_id: this.config.clientId,
			code_verifier: verifier,
		})
		this.addClientSecret(body)
		return parseTokens(await this.postToken(body))
	}

	async refreshTokens(refreshToken: string): Promise<GezyLoginTokens> {
		const body = new URLSearchParams({
			grant_type: 'refresh_token',
			refresh_token: refreshToken,
			client_id: this.config.clientId,
		})
		this.addClientSecret(body)
		return parseTokens(await this.postToken(body))
	}

	private addClientSecret(body: URLSearchParams): void {
		if (this.config.clientSecret !== '') {
			body.set('client_secret', this.config.clientSecret)
		}
	}

	private async postToken(body: URLSearchParams): Promise<unknown> {
		let response: Response
		try {
			response = await this.fetchFn(this.config.tokenUrl, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: body.toString(),
			})
		} catch (error) {
			throw new GezyLoginNetworkError(
				`Could not reach GezyLogin token endpoint: ${(error as Error).message}`,
			)
		}
		const json: unknown = await response.json().catch(() => null)
		if (!response.ok) {
			if (response.status >= 500) {
				throw new GezyLoginNetworkError(
					`GezyLogin token endpoint failed (HTTP ${response.status})`,
				)
			}
			const record = asStringRecord(json)
			const detail =
				typeof record?.error === 'string' ? record.error : response.statusText
			throw new GezyLoginError(
				`GezyLogin token endpoint rejected the request: ${detail}`,
				response.status,
			)
		}
		return json
	}

	async fetchUserinfo(accessToken: string): Promise<GezyLoginClaims> {
		let response: Response
		try {
			response = await this.fetchFn(this.config.userinfoUrl, {
				method: 'GET',
				headers: { authorization: `Bearer ${accessToken}` },
			})
		} catch (error) {
			throw new GezyLoginNetworkError(
				`Could not reach GezyLogin userinfo endpoint: ${(error as Error).message}`,
			)
		}
		if (!response.ok) {
			if (response.status >= 500) {
				throw new GezyLoginNetworkError(
					`GezyLogin userinfo endpoint failed (HTTP ${response.status})`,
				)
			}
			throw new GezyLoginError(
				`GezyLogin userinfo rejected the token (HTTP ${response.status})`,
				response.status,
			)
		}
		return parseClaims(await response.json().catch(() => null))
	}

	/**
	 * Fetch mentah untuk penyalinan foto profil (0.10.0): memakai
	 * fetchFn yang sama dengan login supaya tes bisa menyuntikkan
	 * mock. Pemanggil wajib memeriksa origin URL picture dulu
	 * (src/users/photo.ts) sebelum mengirim token apa pun.
	 */
	fetchForPhoto(url: string, init?: RequestInit): Promise<Response> {
		return this.fetchFn(url, init)
	}

	/** Cabut token saat logout. Best-effort: tidak pernah melempar. */
	async revokeToken(token: string): Promise<void> {
		try {
			await this.fetchFn(this.config.revokeUrl, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ token }).toString(),
			})
		} catch {
			// Sesi lokal tetap dihapus; gagal cabut tidak memblokir logout.
		}
	}
}
