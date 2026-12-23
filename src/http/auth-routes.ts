/**
 * Rute login/logout OIDC GezyLogin.
 *
 * GET /auth/sso/start (kanonis) dan GET /auth/login (alias lama)
 *   -> buat login state sekali pakai (verifier PKCE + nonce di
 *      login_states, 10 menit), ikat ke browser dengan cookie
 *      HttpOnly, redirect ke authorize pusat. Query ekstra
 *      (mis. audience dari Portal) ditoleransi; hanya next dibaca.
 * GET /auth/callback?code&state
 *   -> validasi state (cookie + baris server, sekali pakai), tukar
 *      code, cek klaim id_token, ambil userinfo, JIT user lokal,
 *      buat sesi, redirect.
 * POST /auth/logout -> cabut refresh token (best-effort), hapus
 *   sesi lokal, bersihkan cookie.
 * GET /auth/me -> pengguna sesi sekarang atau 401.
 */

import { Elysia } from 'elysia'
import type { RowDataPacket } from 'mysql2/promise'
import {
	buildAuthorizeUrl,
	createPkcePair,
	decodeJwtPayload,
	type GezyLoginClaims,
	type GezyLoginClient,
	GezyLoginError,
	GezyLoginNetworkError,
	type GezyLoginTokens,
	randomTokenString,
	verifyIdTokenClaims,
} from '../auth/gezylogin.js'
import { upsertUserFromClaims } from '../auth/identity.js'
import {
	LOGIN_STATE_COOKIE,
	parseCookies,
	SESSION_COOKIE,
	type SessionService,
} from '../auth/sessions.js'
import type { GezyLoginConfig } from '../config.js'
import type { DbPool } from '../db/pool.js'
import { DirectoryClient, directoryConfigured } from '../directory/client.js'
import {
	getPhotoBytes,
	getPhotoMeta,
	photoUrlFor,
	refreshPhotoFromPicture,
} from '../users/photo.js'
import { UnauthorizedError } from './errors.js'

const LOGIN_STATE_TTL_MS = 10 * 60 * 1000

interface LoginStateRow extends RowDataPacket {
	state: string
	code_verifier: string
	nonce: string
	redirect_after: string | null
	expires_at: Date
}

function stateCookieValue(state: string, secure: boolean, maxAge: number) {
	const parts = [
		`${LOGIN_STATE_COOKIE}=${encodeURIComponent(state)}`,
		'Path=/auth',
		'HttpOnly',
		'SameSite=Lax',
		`Max-Age=${maxAge}`,
	]
	if (secure) parts.push('Secure')
	return parts.join('; ')
}

function safeRedirectAfter(value: unknown): string {
	if (typeof value !== 'string' || value === '') return '/'
	if (!value.startsWith('/') || value.startsWith('//')) return '/'
	return value
}

function redirectResponse(url: string, cookies: string[]): Response {
	const response = Response.redirect(url, 302)
	for (const cookie of cookies) response.headers.append('Set-Cookie', cookie)
	return response
}

export interface AuthAppOptions {
	/** Dipanggil sesudah login SSO berhasil (mis. segarkan nama sekolah pusat). */
	readonly onLogin?: () => Promise<void>
	/** Versi aplikasi untuk footer halaman galat login. */
	readonly version?: string
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
}

/**
 * Halaman galat login untuk navigasi browser (0.9.6). Callback SSO
 * dibuka browser, bukan klien API — kegagalannya tidak boleh
 * tampil sebagai JSON mentah bahasa Inggris (kejadian pengawas
 * murni ditolak Perpus, 23 Des 2026). Pesan internal token/id_token
 * tidak ditampilkan; yang tampil sebab yang bisa ditindaklanjuti.
 */
export function loginErrorPage(
	message: string,
	status: number,
	version = '',
): Response {
	const versionLine =
		version === '' ? '' : `<div>Versi ${escapeHtml(version)}</div>`
	return new Response(
		`<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Login Belum Berhasil — Gezy-Perpus</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:flex;flex-direction:column;background:#faf7f2;color:#1f2937}
main{flex:1;display:flex;align-items:center;justify-content:center;padding:1.5rem}
.card{background:#fff;border:1px solid #e5e0d5;border-radius:1rem;padding:2rem;max-width:26rem;width:100%;text-align:center;box-shadow:0 4px 24px rgba(0,0,0,.06)}
h1{font-size:1.35rem;margin:0 0 .75rem}
p{line-height:1.6;margin:0 0 1.5rem}
a.btn{display:inline-block;background:#92400e;color:#fff;text-decoration:none;padding:.7rem 1.4rem;border-radius:.6rem;font-weight:600}
a.home{display:block;margin-top:1rem;color:#92400e}
footer{text-align:center;padding:1rem;font-size:.85rem;color:#6b7280;line-height:1.6}
</style>
</head>
<body>
<main><div class="card">
<h1>Login Belum Berhasil</h1>
<p>${escapeHtml(message)}</p>
<a class="btn" href="/auth/sso/start">Coba Masuk Lagi</a>
<a class="home" href="/">Ke halaman utama</a>
</div></main>
<footer><div>© 2026 GezyTech App · Dikembangkan oleh PakGun</div>${versionLine}</footer>
</body>
</html>`,
		{ status, headers: { 'content-type': 'text/html; charset=utf-8' } },
	)
}

/** Pesan manusia untuk kegagalan SSO; detail internal disembunyikan. */
export function humanLoginError(error: GezyLoginError): string {
	if (error instanceof GezyLoginNetworkError) {
		return 'GezyLogin sedang tidak terjangkau. Coba masuk lagi sebentar lagi.'
	}
	if (error.message === 'account is deactivated') {
		return 'Akun Anda sedang nonaktif di Gezy-Perpus. Hubungi admin perpustakaan untuk mengaktifkannya lagi.'
	}
	if (
		error.message.startsWith('Peran pusat') ||
		error.message.startsWith('Akun pusat')
	) {
		return error.message
	}
	return 'GezyLogin menolak permintaan masuk ini. Coba masuk lagi; bila berulang, hubungi admin.'
}

export function createAuthApp(
	pool: DbPool,
	config: GezyLoginConfig,
	client: GezyLoginClient,
	sessions: SessionService,
	options: AuthAppOptions = {},
) {
	const startLogin = async ({ query }: { query: Record<string, unknown> }) => {
		if (!config.integrated) {
			// Mode mandiri: tidak ada GezyLogin yang dituju.
			return loginErrorPage(
				'Mode mandiri: masuk memakai username dan kata sandi lokal di halaman utama.',
				400,
				options.version,
			)
		}
		const state = randomTokenString()
		const nonce = randomTokenString()
		const pkce = createPkcePair()
		await pool.query(
			`INSERT INTO login_states
				(state, code_verifier, nonce, redirect_after, expires_at)
			 VALUES (?, ?, ?, ?, ?)`,
			[
				state,
				pkce.verifier,
				nonce,
				safeRedirectAfter(query.next),
				new Date(Date.now() + LOGIN_STATE_TTL_MS),
			],
		)
		return redirectResponse(
			buildAuthorizeUrl(config, state, nonce, pkce.challenge),
			[stateCookieValue(state, config.cookieSecure, LOGIN_STATE_TTL_MS / 1000)],
		)
	}

	return new Elysia().group('/auth', (group) =>
		group
			.get('/sso/start', startLogin)
			.get('/login', startLogin)
			.get('/callback', async ({ query, request }) => {
				const { code, state } = query
				if (
					typeof code !== 'string' ||
					code === '' ||
					typeof state !== 'string' ||
					state === ''
				) {
					return loginErrorPage(
						'Tautan masuk tidak lengkap. Silakan masuk lagi dari halaman utama.',
						400,
						options.version,
					)
				}
				if (
					parseCookies(request.headers.get('cookie'))[LOGIN_STATE_COOKIE] !==
					state
				) {
					return loginErrorPage(
						'Sesi masuk tidak cocok dengan browser ini, mungkin tautannya dibuka di browser lain. Silakan masuk lagi.',
						400,
						options.version,
					)
				}
				const [rows] = await pool.query<LoginStateRow[]>(
					'SELECT * FROM login_states WHERE state = ?',
					[state],
				)
				await pool.query('DELETE FROM login_states WHERE state = ?', [state])
				const loginState = rows[0]
				if (loginState === undefined) {
					return loginErrorPage(
						'Tautan masuk sudah dipakai atau tidak dikenal. Silakan masuk lagi.',
						400,
						options.version,
					)
				}
				if (loginState.expires_at.getTime() <= Date.now()) {
					return loginErrorPage(
						'Tautan masuk sudah kedaluwarsa. Silakan masuk lagi.',
						400,
						options.version,
					)
				}

				let tokens: GezyLoginTokens
				let claims: GezyLoginClaims
				let idTokenPicture: string | null | undefined
				let idTokenPictureUpdatedAt: string | null = null
				try {
					tokens = await client.exchangeCode(code, loginState.code_verifier)
					const payload = decodeJwtPayload(tokens.idToken)
					if (payload === null) {
						throw new GezyLoginError('unreadable id_token')
					}
					verifyIdTokenClaims(payload, config, loginState.nonce)
					idTokenPicture =
						typeof payload.picture === 'string'
							? payload.picture
							: payload.picture === null
								? null
								: undefined
					idTokenPictureUpdatedAt =
						typeof payload.picture_updated_at === 'string'
							? payload.picture_updated_at
							: null
					claims = await client.fetchUserinfo(tokens.accessToken)
					if (typeof payload.sub === 'string' && payload.sub !== claims.sub) {
						throw new GezyLoginError('id_token and userinfo disagree')
					}
				} catch (error) {
					if (error instanceof GezyLoginError) {
						return loginErrorPage(humanLoginError(error), 401, options.version)
					}
					throw error
				}

				let user: { id: number }
				try {
					user = await upsertUserFromClaims(pool, claims)
				} catch (error) {
					if (error instanceof GezyLoginError) {
						return loginErrorPage(humanLoginError(error), 401, options.version)
					}
					throw error
				}
				// Foto profil pusat (0.10.0, kontrak §7i): salin berkas
				// picture server-ke-server token client_credentials,
				// atau hapus salinan asal pusat bila picture null.
				// Best-effort — gagal foto tidak menggagalkan login.
				const pictureClaim =
					claims.picture !== undefined ? claims.picture : idTokenPicture
				if (pictureClaim !== undefined) {
					const directory = new DirectoryClient(config, (url, init) =>
						client.fetchForPhoto(url, init),
					)
					await refreshPhotoFromPicture(pool, {
						userId: user.id,
						picture: pictureClaim,
						pictureUpdatedAt:
							claims.pictureUpdatedAt ?? idTokenPictureUpdatedAt,
						bases: [config.directoryBaseUrl, config.issuer],
						getToken: async () =>
							directoryConfigured(config) ? directory.requestToken() : null,
						fetchFn: (url, init) => client.fetchForPhoto(url, init),
					}).catch(() => 'gagal' as const)
				}
				const session = await sessions.createSession(user.id, tokens)
				// Nama sekolah pusat disegarkan sesudah login; gagal
				// di sini tidak boleh menggagalkan login.
				if (options.onLogin !== undefined) {
					void options.onLogin().catch(() => {})
				}
				return redirectResponse(loginState.redirect_after ?? '/', [
					session.cookie,
					stateCookieValue('', config.cookieSecure, 0),
				])
			})
			.post('/logout', async ({ request }) => {
				const sessionId = parseCookies(request.headers.get('cookie'))[
					SESSION_COOKIE
				]
				if (sessionId !== undefined && sessionId !== '') {
					const refreshToken = await sessions.readRefreshToken(sessionId)
					if (refreshToken !== null) await client.revokeToken(refreshToken)
					await sessions.destroySession(sessionId)
				}
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: {
						'content-type': 'application/json',
						'Set-Cookie': sessions.clearCookie(),
					},
				})
			})
			.get('/me', async ({ request }) => {
				const resolved = await sessions.resolveSession(request)
				if (resolved === null) {
					throw new UnauthorizedError('Not signed in')
				}
				const [rows] = await pool.query<
					(RowDataPacket & {
						id: number
						full_name: string
						username: string | null
						email: string | null
						school: string | null
						role: string
						role_override: number
						status: string
						must_change_password: number
						has_local_password: number
					})[]
				>(
					`SELECT id, full_name, username, email, school, role, role_override, status,
					        must_change_password,
					        (password_hash IS NOT NULL) AS has_local_password
					 FROM users WHERE id = ?`,
					[resolved.userId],
				)
				const user = rows[0]
				if (user === undefined || user.status !== 'active') {
					throw new UnauthorizedError('Not signed in')
				}
				return {
					id: user.id,
					role: user.role,
					roleOverride: Number(user.role_override) === 1,
					fullName: user.full_name,
					username: user.username,
					email: user.email,
					school: user.school,
					mustChangePassword: Number(user.must_change_password) === 1,
					hasLocalPassword: Number(user.has_local_password) === 1,
					integrated: config.integrated,
					photoUrl: photoUrlFor(await getPhotoMeta(pool, user.id)),
				}
			})
			.get('/me/photo', async ({ request }) => {
				// Salinan lokal foto profil (0.10.0): hanya pemilik
				// sesi. Belum berfoto -> 404, header menampilkan
				// inisial. picture pusat tidak pernah jadi <img src>.
				const resolved = await sessions.resolveSession(request)
				if (resolved === null) {
					throw new UnauthorizedError('Not signed in')
				}
				const photo = await getPhotoBytes(pool, resolved.userId)
				if (photo === null) {
					return new Response(
						JSON.stringify({ error: 'Belum ada foto profil.' }),
						{ status: 404, headers: { 'content-type': 'application/json' } },
					)
				}
				const etag = `"foto-${photo.updatedAt.getTime()}"`
				if (request.headers.get('if-none-match') === etag) {
					return new Response(null, {
						status: 304,
						headers: { etag, 'cache-control': 'private, max-age=300' },
					})
				}
				return new Response(new Uint8Array(photo.bytes), {
					headers: {
						'content-type': photo.mime,
						'cache-control': 'private, max-age=300',
						etag,
					},
				})
			}),
	)
}
