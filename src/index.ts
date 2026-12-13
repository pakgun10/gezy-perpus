import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GezyLoginClient } from './auth/gezylogin.js'
import { SessionService } from './auth/sessions.js'
import { loadConfig, loadGezyLoginConfig } from './config.js'
import { createPool } from './db/pool.js'
import { createAuthApp } from './http/auth-routes.js'
import { startServer } from './server.js'

const config = loadConfig()
const gezyloginConfig = loadGezyLoginConfig()
const pool = createPool(config)
const client = new GezyLoginClient(gezyloginConfig)
const sessions = new SessionService(pool, client, gezyloginConfig.sessionKey, {
	cookieSecure: gezyloginConfig.cookieSecure,
})
const authApp = createAuthApp(pool, gezyloginConfig, client, sessions)
const staticDir = join(dirname(fileURLToPath(import.meta.url)), '..')

startServer(config, pool, authApp, { staticDir })
