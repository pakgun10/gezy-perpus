import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { loadConfig, loadGezyLoginConfig } from '../src/config.js'

const SESSION_KEY = randomBytes(32).toString('base64')

describe('loadConfig', () => {
	test('membaca env lengkap', () => {
		const config = loadConfig({
			PORT: '3026',
			DB_HOST: '127.0.0.1',
			DB_PORT: '3306',
			DB_USER: 'gezyperpus',
			DB_PASSWORD: 'rahasia',
			DB_NAME: 'gezyperpus',
		})
		expect(config.port).toBe(3026)
		expect(config.dbName).toBe('gezyperpus')
	})

	test('gagal bila ada yang kosong', () => {
		expect(() => loadConfig({ PORT: '3026' })).toThrow('DB_HOST')
	})

	test('port tidak sah ditolak', () => {
		expect(() =>
			loadConfig({
				PORT: 'abc',
				DB_HOST: 'h',
				DB_PORT: '3306',
				DB_USER: 'u',
				DB_PASSWORD: 'p',
				DB_NAME: 'd',
			}),
		).toThrow('Invalid PORT')
	})
})

describe('loadGezyLoginConfig', () => {
	test('bawaan kontrak perpus', () => {
		const config = loadGezyLoginConfig({ SESSION_KEY })
		expect(config.issuer).toBe('https://sso.pakgun.web.id')
		expect(config.clientId).toBe('perpus')
		expect(config.redirectUri).toBe(
			'https://perpus.pakgun.web.id/auth/callback',
		)
		expect(config.clientSecret).toBe('')
		expect(config.authorizeUrl).toBe(
			'https://sso.pakgun.web.id/oauth/authorize',
		)
		expect(config.cookieSecure).toBe(true)
		expect(config.sessionKey.length).toBe(32)
	})

	test('SESSION_KEY wajib dan tepat 32 byte', () => {
		expect(() => loadGezyLoginConfig({})).toThrow('SESSION_KEY')
		expect(() =>
			loadGezyLoginConfig({
				SESSION_KEY: randomBytes(16).toString('base64'),
			}),
		).toThrow('32 bytes')
	})
})
