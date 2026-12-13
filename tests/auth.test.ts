import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import {
	buildAuthorizeUrl,
	createPkcePair,
	mapGezyLoginRoles,
	pkceChallenge,
	verifyIdTokenClaims,
} from '../src/auth/gezylogin.js'
import { decryptToken, encryptToken } from '../src/auth/sessions.js'
import { loadGezyLoginConfig } from '../src/config.js'

const config = loadGezyLoginConfig({
	SESSION_KEY: randomBytes(32).toString('base64'),
})

describe('pemetaan peran pusat', () => {
	test('admin/superadmin/guru/murid', () => {
		expect(mapGezyLoginRoles(['admin'])).toBe('admin')
		expect(mapGezyLoginRoles(['superadmin'])).toBe('admin')
		expect(mapGezyLoginRoles(['guru'])).toBe('guru')
		expect(mapGezyLoginRoles(['murid'])).toBe('murid')
	})

	test('peran tertinggi menang', () => {
		expect(mapGezyLoginRoles(['murid', 'guru'])).toBe('guru')
		expect(mapGezyLoginRoles(['guru', 'admin'])).toBe('admin')
	})

	test('peran tak dikenal dan kosong ditolak', () => {
		expect(() => mapGezyLoginRoles(['ortu'])).toThrow('Unknown role')
		expect(() => mapGezyLoginRoles(['petugas'])).toThrow('Unknown role')
		expect(() => mapGezyLoginRoles([])).toThrow('no known role')
	})
})

describe('PKCE dan authorize URL', () => {
	test('vektor RFC 7636', () => {
		expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
			'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
		)
	})

	test('pasangan PKCE konsisten', () => {
		const pair = createPkcePair()
		expect(pair.challenge).toBe(pkceChallenge(pair.verifier))
	})

	test('authorize URL memuat parameter kontrak', () => {
		const url = new URL(
			buildAuthorizeUrl(config, 'state123', 'nonce123', 'challenge123'),
		)
		expect(url.origin + url.pathname).toBe(
			'https://sso.pakgun.web.id/oauth/authorize',
		)
		expect(url.searchParams.get('response_type')).toBe('code')
		expect(url.searchParams.get('client_id')).toBe('perpus')
		expect(url.searchParams.get('redirect_uri')).toBe(
			'https://perpus.pakgun.web.id/auth/callback',
		)
		expect(url.searchParams.get('scope')).toBe('openid')
		expect(url.searchParams.get('state')).toBe('state123')
		expect(url.searchParams.get('nonce')).toBe('nonce123')
		expect(url.searchParams.get('code_challenge')).toBe('challenge123')
		expect(url.searchParams.get('code_challenge_method')).toBe('S256')
	})
})

describe('klaim id_token', () => {
	const now = Date.now()
	const valid = {
		iss: config.issuer,
		aud: 'perpus',
		exp: Math.floor(now / 1000) + 900,
	}

	test('nonce absen diterima, nonce salah ditolak', () => {
		expect(() =>
			verifyIdTokenClaims({ ...valid }, config, 'nonce123', now),
		).not.toThrow()
		expect(() =>
			verifyIdTokenClaims(
				{ ...valid, nonce: 'nonce123' },
				config,
				'nonce123',
				now,
			),
		).not.toThrow()
		expect(() =>
			verifyIdTokenClaims({ ...valid, nonce: 'lain' }, config, 'nonce123', now),
		).toThrow('nonce')
	})

	test('issuer/audience/kedaluwarsa ditolak', () => {
		expect(() =>
			verifyIdTokenClaims({ ...valid, iss: 'https://lain' }, config, 'n', now),
		).toThrow('issuer')
		expect(() =>
			verifyIdTokenClaims({ ...valid, aud: 'kbm' }, config, 'n', now),
		).toThrow('audience')
		expect(() =>
			verifyIdTokenClaims(
				{ ...valid, exp: Math.floor(now / 1000) - 1 },
				config,
				'n',
				now,
			),
		).toThrow('expired')
	})
})

describe('enkripsi token sesi', () => {
	test('round-trip dan deteksi utak-atik', () => {
		const key = randomBytes(32)
		const encoded = encryptToken(key, 'refresh-token-rahasia')
		expect(encoded).not.toContain('refresh-token-rahasia')
		expect(decryptToken(key, encoded)).toBe('refresh-token-rahasia')
		const tampered = Buffer.from(encoded, 'base64')
		tampered[tampered.length - 1] =
			(tampered[tampered.length - 1] as number) ^ 1
		expect(() => decryptToken(key, tampered.toString('base64'))).toThrow()
		expect(() => decryptToken(randomBytes(32), encoded)).toThrow()
	})
})
