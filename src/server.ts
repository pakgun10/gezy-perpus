import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import type { AppConfig } from './config.js'
import type { DbPool } from './db/pool.js'
import type { createApiApp } from './http/api-routes.js'
import type { createAuthApp } from './http/auth-routes.js'
import { AppError } from './http/errors.js'

export const SERVICE_NAME = 'gezy-perpus'
export const SERVICE_VERSION = '0.9.1'
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024

export interface CreateAppOptions {
	/** Direktori berisi index.html shell UI; GET / menyajikannya. */
	readonly staticDir?: string
	/** Rute API /api/v1 (0.2.0). */
	readonly apiApp?: ReturnType<typeof createApiApp>
}

export function createApp(
	pool: DbPool,
	authApp?: ReturnType<typeof createAuthApp>,
	options: CreateAppOptions = {},
) {
	let staticHtml: string | null = null
	let faviconSvg: string | null = null
	if (options.staticDir !== undefined) {
		const candidate = join(options.staticDir, 'index.html')
		if (existsSync(candidate)) {
			staticHtml = readFileSync(candidate, 'utf8')
		}
		const faviconCandidate = join(options.staticDir, 'favicon.svg')
		if (existsSync(faviconCandidate)) {
			faviconSvg = readFileSync(faviconCandidate, 'utf8')
		}
	}

	const app = new Elysia()
		.resolve(({ headers }) => ({
			requestId: headers['x-request-id'] ?? crypto.randomUUID(),
		}))
		.onRequest(({ request }) => {
			console.log(`${request.method} ${new URL(request.url).pathname}`)
		})
		.onAfterHandle(({ request, requestId, set }) => {
			console.log(
				`[${requestId}] ${request.method} ${new URL(request.url).pathname} -> ${set.status ?? 200}`,
			)
		})
		.onError(({ code, error, set }) => {
			if (error instanceof AppError) {
				set.status = error.status
				return { error: { code: error.code, message: error.message } }
			}
			if (code === 'NOT_FOUND') {
				set.status = 404
				return { error: { code: 'NOT_FOUND', message: 'Route not found' } }
			}
			if (code === 'PARSE' || code === 'VALIDATION') {
				set.status = 400
				return {
					error: { code: 'VALIDATION_ERROR', message: 'Malformed request' },
				}
			}
			set.status = 500
			console.error(`[error] ${code}:`, error)
			return {
				error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
			}
		})
		.get('/', () =>
			staticHtml !== null
				? new Response(staticHtml, {
						headers: { 'content-type': 'text/html; charset=utf-8' },
					})
				: { service: SERVICE_NAME, version: SERVICE_VERSION, status: 'ok' },
		)
		.get('/favicon.svg', ({ set }) => {
			if (faviconSvg === null) {
				set.status = 404
				return { error: { code: 'NOT_FOUND', message: 'Route not found' } }
			}
			return new Response(faviconSvg, {
				headers: {
					'content-type': 'image/svg+xml',
					'cache-control': 'public, max-age=86400',
				},
			})
		})
		.get('/health', async ({ set }) => {
			try {
				await pool.query('SELECT 1 AS one')
				return { status: 'ok', db: 'ok', version: SERVICE_VERSION }
			} catch (error) {
				console.error('[health] database check failed:', error)
				set.status = 503
				return { status: 'degraded', db: 'error', version: SERVICE_VERSION }
			}
		})

	if (authApp !== undefined) app.use(authApp)
	if (options.apiApp !== undefined) app.use(options.apiApp)
	return app
}

export interface ServerHandle {
	readonly app: ReturnType<typeof createApp>
	readonly stop: () => Promise<void>
}

export function startServer(
	config: AppConfig,
	pool: DbPool,
	authApp?: ReturnType<typeof createAuthApp>,
	options: CreateAppOptions = {},
): ServerHandle {
	const app = createApp(pool, authApp, options)
	app.listen({ port: config.port, maxRequestBodySize: MAX_REQUEST_BODY_BYTES })
	console.log(`${SERVICE_NAME} listening on http://localhost:${config.port}`)

	let stopping = false
	const stop = async (): Promise<void> => {
		if (stopping) return
		stopping = true
		console.log('Shutting down gracefully...')
		app.stop()
		await pool.end()
		console.log('Shutdown complete.')
	}
	process.on('SIGTERM', () => void stop().then(() => process.exit(0)))
	process.on('SIGINT', () => void stop().then(() => process.exit(0)))
	return { app, stop }
}
