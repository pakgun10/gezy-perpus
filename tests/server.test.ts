import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import type { DbPool } from '../src/db/pool.js'
import { createApp, SERVICE_VERSION } from '../src/server.js'

function fakePool(fail = false): DbPool {
	return {
		query: async () => {
			if (fail) throw new Error('db down')
			return [[{ one: 1 }]]
		},
	} as unknown as DbPool
}

describe('server fondasi', () => {
	test('GET /health ok dengan pool palsu', async () => {
		const app = createApp(fakePool())
		const res = await app.handle(new Request('http://localhost/health'))
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			status: 'ok',
			db: 'ok',
			version: SERVICE_VERSION,
		})
	})

	test('GET /health degraded 503 bila DB gagal', async () => {
		const app = createApp(fakePool(true))
		const res = await app.handle(new Request('http://localhost/health'))
		expect(res.status).toBe(503)
		const body = (await res.json()) as { status: string; db: string }
		expect(body.status).toBe('degraded')
		expect(body.db).toBe('error')
	})

	test('GET / menyajikan shell UI', async () => {
		const app = createApp(fakePool(), undefined, {
			staticDir: join(import.meta.dir, '..'),
		})
		const res = await app.handle(new Request('http://localhost/'))
		expect(res.status).toBe(200)
		const html = await res.text()
		expect(html).toContain('Gezy-Perpus')
		expect(html).toContain('/auth/sso/start')
		expect(html).toContain('Versi 0.10.0')
		expect(html).toContain(
			'<link rel="icon" type="image/svg+xml" href="/favicon.svg">',
		)
	})

	test('GET /favicon.svg menyajikan favicon keluarga GezyTech', async () => {
		const app = createApp(fakePool(), undefined, {
			staticDir: join(import.meta.dir, '..'),
		})
		const res = await app.handle(new Request('http://localhost/favicon.svg'))
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toContain('image/svg+xml')
		const svg = await res.text()
		expect(svg).toContain('viewBox="0 0 24 24"')
		expect(svg).toContain('fill="#92400e"')
	})

	test('GET /favicon.svg tetap tersaji tanpa staticDir favicon (regresi 404 live 0.9.1)', async () => {
		for (const options of [{}, { staticDir: '/tmp/tidak-ada-favicon-di-sini' }]) {
			const app = createApp(fakePool(), undefined, options)
			const res = await app.handle(new Request('http://localhost/favicon.svg'))
			expect(res.status).toBe(200)
			expect(res.headers.get('content-type')).toContain('image/svg+xml')
			expect(await res.text()).toContain('fill="#92400e"')
		}
	})

	test('rute tak dikenal memakai envelope galat', async () => {
		const app = createApp(fakePool())
		const res = await app.handle(new Request('http://localhost/tidak-ada'))
		expect(res.status).toBe(404)
		const body = (await res.json()) as { error: { code: string } }
		expect(body.error.code).toBe('NOT_FOUND')
	})
})
