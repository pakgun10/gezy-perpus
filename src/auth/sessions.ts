/**
 * Sesi server-side. Cookie browser hanya berisi id sesi acak
 * (HttpOnly); access/refresh token hidup di tabel sessions,
 * terenkripsi AES-256-GCM dengan SESSION_KEY. Umur sesi mengikuti
 * refresh token (7 hari); access token 15 menit disegarkan
 * transparan. Refresh gagal karena pusat tak terjangkau tidak
 * mengakhiri sesi (keputusan owner di GezyKBM); invalid_grant
 * mengakhiri sesi.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { DbPool } from '../db/pool.js'
import type { GezyLoginTokens } from './gezylogin.js'
import { type GezyLoginClient, GezyLoginNetworkError } from './gezylogin.js'

export const SESSION_COOKIE = 'gezyperpus_session'
export const LOGIN_STATE_COOKIE = 'gezyperpus_oauth_state'
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12

/** base64(iv || authTag || ciphertext); tag mendeteksi utak-atik. */
export function encryptToken(key: Buffer, plaintext: string): string {
	const iv = randomBytes(IV_BYTES)
	const cipher = createCipheriv(ALGORITHM, key, iv)
	const ciphertext = Buffer.concat([
		cipher.update(plaintext, 'utf8'),
		cipher.final(),
	])
	return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')
}

export function decryptToken(key: Buffer, encoded: string): string {
	const data = Buffer.from(encoded, 'base64')
	const iv = data.subarray(0, IV_BYTES)
	const tag = data.subarray(IV_BYTES, IV_BYTES + 16)
	const ciphertext = data.subarray(IV_BYTES + 16)
	const decipher = createDecipheriv(ALGORITHM, key, iv)
	decipher.setAuthTag(tag)
	return Buffer.concat([
		decipher.update(ciphertext),
		decipher.final(),
	]).toString('utf8')
}

export function parseCookies(header: string | null): Record<string, string> {
	const out: Record<string, string> = {}
	if (header === null || header === '') return out
	for (const part of header.split(';')) {
		const index = part.indexOf('=')
		if (index <= 0) continue
		const name = part.slice(0, index).trim()
		if (name !== '') {
			out[name] = decodeURIComponent(part.slice(index + 1).trim())
		}
	}
	return out
}

function sessionCookieValue(
	sessionId: string,
	maxAgeSeconds: number,
	secure: boolean,
): string {
	const parts = [
		`${SESSION_COOKIE}=${encodeURIComponent(sessionId)}`,
		'Path=/',
		'HttpOnly',
		'SameSite=Lax',
		`Max-Age=${maxAgeSeconds}`,
	]
	if (secure) parts.push('Secure')
	return parts.join('; ')
}

interface SessionRow extends RowDataPacket {
	id: string
	user_id: number
	refresh_token_enc: string
	access_token_enc: string
	access_token_expires_at: Date | null
	expires_at: Date
}

export class SessionService {
	private readonly pool: DbPool
	private readonly client: GezyLoginClient
	private readonly key: Buffer
	private readonly cookieSecure: boolean

	constructor(
		pool: DbPool,
		client: GezyLoginClient,
		key: Buffer,
		options: { cookieSecure: boolean },
	) {
		this.pool = pool
		this.client = client
		this.key = key
		this.cookieSecure = options.cookieSecure
	}

	async createSession(
		userId: number,
		tokens: GezyLoginTokens,
		nowMs: number = Date.now(),
	): Promise<{ sessionId: string; cookie: string }> {
		const sessionId = randomBytes(32).toString('hex')
		await this.pool.query<ResultSetHeader>(
			`INSERT INTO sessions
				(id, user_id, refresh_token_enc, access_token_enc, access_token_expires_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			[
				sessionId,
				userId,
				tokens.refreshToken === null
					? ''
					: encryptToken(this.key, tokens.refreshToken),
				encryptToken(this.key, tokens.accessToken),
				new Date(nowMs + tokens.expiresIn * 1000),
				new Date(nowMs + SESSION_TTL_SECONDS * 1000),
			],
		)
		return {
			sessionId,
			cookie: sessionCookieValue(
				sessionId,
				SESSION_TTL_SECONDS,
				this.cookieSecure,
			),
		}
	}

	/**
	 * Sesi login lokal (0.7.0): tanpa token pusat. access_token_enc
	 * kosong adalah penandanya; umur mengikuti SESSION_TTL_SECONDS
	 * yang sama dengan sesi SSO.
	 */
	async createLocalSession(
		userId: number,
		nowMs: number = Date.now(),
	): Promise<{ sessionId: string; cookie: string }> {
		const sessionId = randomBytes(32).toString('hex')
		const expiresAt = new Date(nowMs + SESSION_TTL_SECONDS * 1000)
		await this.pool.query<ResultSetHeader>(
			`INSERT INTO sessions
				(id, user_id, refresh_token_enc, access_token_enc, access_token_expires_at, expires_at)
			 VALUES (?, ?, '', '', ?, ?)`,
			[sessionId, userId, expiresAt, expiresAt],
		)
		return {
			sessionId,
			cookie: sessionCookieValue(
				sessionId,
				SESSION_TTL_SECONDS,
				this.cookieSecure,
			),
		}
	}

	/** User id dari cookie sesi, atau null bila tidak ada sesi sah. */
	async resolveSession(request: Request): Promise<{ userId: number } | null> {
		const sessionId = parseCookies(request.headers.get('cookie'))[
			SESSION_COOKIE
		]
		if (sessionId === undefined || sessionId === '') return null
		const [rows] = await this.pool.query<SessionRow[]>(
			'SELECT * FROM sessions WHERE id = ?',
			[sessionId],
		)
		const row = rows[0]
		if (row === undefined) return null
		const nowMs = Date.now()
		if (row.expires_at.getTime() <= nowMs) {
			await this.destroySession(sessionId)
			return null
		}
		// Sesi lokal (0.7.0): tidak ada token yang perlu disegarkan.
		if (row.access_token_enc === '') return { userId: row.user_id }
		if ((row.access_token_expires_at?.getTime() ?? 0) > nowMs + 60 * 1000) {
			return { userId: row.user_id }
		}
		return this.refreshOrGrace(row, nowMs)
	}

	private async refreshOrGrace(
		row: SessionRow,
		nowMs: number,
	): Promise<{ userId: number } | null> {
		if (row.refresh_token_enc === '') {
			await this.destroySession(row.id)
			return null
		}
		let refreshToken: string
		try {
			refreshToken = decryptToken(this.key, row.refresh_token_enc)
		} catch {
			await this.destroySession(row.id)
			return null
		}
		let tokens: GezyLoginTokens
		try {
			tokens = await this.client.refreshTokens(refreshToken)
		} catch (error) {
			if (error instanceof GezyLoginNetworkError) {
				return { userId: row.user_id }
			}
			await this.destroySession(row.id)
			return null
		}
		await this.pool.query(
			`UPDATE sessions
			 SET refresh_token_enc = ?, access_token_enc = ?, access_token_expires_at = ?
			 WHERE id = ?`,
			[
				tokens.refreshToken === null
					? row.refresh_token_enc
					: encryptToken(this.key, tokens.refreshToken),
				encryptToken(this.key, tokens.accessToken),
				new Date(nowMs + tokens.expiresIn * 1000),
				row.id,
			],
		)
		return { userId: row.user_id }
	}

	async destroySession(sessionId: string): Promise<void> {
		await this.pool.query('DELETE FROM sessions WHERE id = ?', [sessionId])
	}

	async readRefreshToken(sessionId: string): Promise<string | null> {
		const [rows] = await this.pool.query<SessionRow[]>(
			'SELECT refresh_token_enc FROM sessions WHERE id = ?',
			[sessionId],
		)
		const row = rows[0]
		if (row === undefined || row.refresh_token_enc === '') return null
		try {
			return decryptToken(this.key, row.refresh_token_enc)
		} catch {
			return null
		}
	}

	clearCookie(): string {
		return sessionCookieValue('', 0, this.cookieSecure)
	}
}
