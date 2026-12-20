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
import { UnauthorizedError, ValidationError } from './errors.js'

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
			throw new ValidationError(
				'Mode mandiri: masuk memakai username dan kata sandi lokal di halaman utama.',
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
				if (typeof code !== 'string' || code === '') {
					throw new ValidationError('Missing code in login callback')
				}
				if (typeof state !== 'string' || state === '') {
					throw new ValidationError('Missing state in login callback')
				}
				if (
					parseCookies(request.headers.get('cookie'))[LOGIN_STATE_COOKIE] !==
					state
				) {
					throw new ValidationError('Login state does not match this browser')
				}
				const [rows] = await pool.query<LoginStateRow[]>(
					'SELECT * FROM login_states WHERE state = ?',
					[state],
				)
				await pool.query('DELETE FROM login_states WHERE state = ?', [state])
				const loginState = rows[0]
				if (loginState === undefined) {
					throw new ValidationError('Unknown or already-used login state')
				}
				if (loginState.expires_at.getTime() <= Date.now()) {
					throw new ValidationError('Login state expired — please log in again')
				}

				let tokens: GezyLoginTokens
				let claims: GezyLoginClaims
				try {
					tokens = await client.exchangeCode(code, loginState.code_verifier)
					const payload = decodeJwtPayload(tokens.idToken)
					if (payload === null) {
						throw new GezyLoginError('unreadable id_token')
					}
					verifyIdTokenClaims(payload, config, loginState.nonce)
					claims = await client.fetchUserinfo(tokens.accessToken)
					if (typeof payload.sub === 'string' && payload.sub !== claims.sub) {
						throw new GezyLoginError('id_token and userinfo disagree')
					}
				} catch (error) {
					if (error instanceof GezyLoginError) {
						throw new UnauthorizedError(`Login failed: ${error.message}`)
					}
					throw error
				}

				let user: { id: number }
				try {
					user = await upsertUserFromClaims(pool, claims)
				} catch (error) {
					if (error instanceof GezyLoginError) {
						throw new UnauthorizedError(`Login failed: ${error.message}`)
					}
					throw error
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
				}
			}),
	)
}
