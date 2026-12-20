/**
 * Pengalih aplikasi di header (0.2.0).
 *
 * Tombol grid "Aplikasi" menampilkan daftar aplikasi yang boleh
 * dibuka pengguna login, dari Directory
 * `GET /api/directory/users/:sub/apps` dengan token
 * client_credentials scope directory:read (secret klien perpus).
 * Secret/token hanya di server; browser menerima daftar jadi.
 *
 * Pembacaan respons defensif: array langsung atau `{ apps: [...] }`,
 * item `{ client_id, name, icon, sort_order, href, sso_ready }`.
 * Item tanpa nama/href http(s) sah dibuang. Aplikasi ini sendiri
 * (client_id perpus) ditandai `current` — UI menampilkannya
 * "Sekarang" dan tidak bisa diklik.
 *
 * Gagal apa pun (pusat mati, secret kosong, tanpa sub pusat) bukan
 * galat pengguna: daftar kosong + tautan Portal saja. Hasil sukses
 * di-cache 60 detik per sub; kegagalan tidak di-cache.
 */

import type { GezyLoginConfig } from '../config.js'
import {
	DirectoryClient,
	directoryConfigured,
	type FetchFn,
} from '../directory/client.js'
import { parseSchoolPayload } from '../school/school-name.js'

export interface SwitcherApp {
	readonly clientId: string
	readonly name: string
	readonly icon: string | null
	readonly sortOrder: number
	readonly href: string
	readonly ssoReady: boolean
	/** True untuk Gezy-Perpus sendiri: ditandai "Sekarang", tidak diklik. */
	readonly current: boolean
}

export interface SwitcherResult {
	readonly apps: SwitcherApp[]
	readonly portal: string
	readonly source: 'directory' | 'fallback'
	/** Nama/footer pusat dari `school:{...}` respons apps, bila ada. */
	readonly schoolName: string | null
	readonly schoolFooterText: string | null
	/** Saklar kelola master lokal dari `school:{...}` (0.6.0). */
	readonly schoolLocalMasterManagement: boolean | null
}

export const FALLBACK_PORTAL_URL = 'https://sso.pakgun.web.id/portal'

export function portalUrl(config: GezyLoginConfig | null): string {
	if (config === null) return FALLBACK_PORTAL_URL
	return `${config.issuer.replace(/\/+$/, '')}/portal`
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOrNull(value: unknown): string | null {
	if (typeof value !== 'string') return null
	const trimmed = value.trim()
	return trimmed === '' ? null : trimmed
}

function safeHref(value: unknown): string | null {
	const href = textOrNull(value)
	if (href === null) return null
	try {
		const url = new URL(href)
		if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
		return url.toString()
	} catch {
		return null
	}
}

function sortOrderOf(value: unknown): number {
	const n = typeof value === 'number' ? value : Number(value)
	return Number.isFinite(n) ? n : 0
}

function ssoReadyOf(value: unknown): boolean {
	return value === true || value === 1 || value === '1' || value === 'true'
}

/** Respons pusat -> daftar aplikasi bersih. Murni (diuji unit). */
export function parseAppsPayload(
	body: unknown,
	currentClientId: string,
): SwitcherApp[] {
	const list: unknown[] = Array.isArray(body)
		? body
		: isRecord(body) && Array.isArray(body.apps)
			? body.apps
			: []
	const seen = new Set<string>()
	const apps: SwitcherApp[] = []
	for (const item of list) {
		if (!isRecord(item)) continue
		const clientId = textOrNull(item.client_id)
		const name = textOrNull(item.name)
		const href = safeHref(item.href)
		if (clientId === null || name === null || href === null) continue
		if (seen.has(clientId)) continue
		seen.add(clientId)
		apps.push({
			clientId,
			name,
			icon: textOrNull(item.icon),
			sortOrder: sortOrderOf(item.sort_order),
			href,
			ssoReady: ssoReadyOf(item.sso_ready),
			current: clientId === currentClientId,
		})
	}
	apps.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
	return apps
}

/**
 * Sub pusat untuk bertanya ke Directory: central_user_id hasil
 * sinkronisasi dulu, lalu idp_subject sesi SSO. Akun lokal murni
 * (`local:...`) tidak punya sub -> null (panel hanya Portal).
 */
export function centralSubOf(user: {
	readonly centralUserId: number | string | null
	readonly idpSubject: string | null
}): string | null {
	if (user.centralUserId !== null && String(user.centralUserId) !== '') {
		return String(user.centralUserId)
	}
	const subject = textOrNull(user.idpSubject)
	if (subject === null || subject.startsWith('local:')) return null
	return subject
}

export const APPS_CACHE_TTL_MS = 60_000

interface CacheEntry {
	readonly expiresAt: number
	readonly apps: SwitcherApp[]
	readonly schoolName: string | null
	readonly schoolFooterText: string | null
	readonly schoolLocalMasterManagement: boolean | null
}

export class AppsCache {
	private readonly entries = new Map<string, CacheEntry>()

	get(
		sub: string,
		now: number = Date.now(),
	): {
		apps: SwitcherApp[]
		schoolName: string | null
		schoolFooterText: string | null
		schoolLocalMasterManagement: boolean | null
	} | null {
		const entry = this.entries.get(sub)
		if (entry === undefined) return null
		if (entry.expiresAt <= now) {
			this.entries.delete(sub)
			return null
		}
		return {
			apps: entry.apps,
			schoolName: entry.schoolName,
			schoolFooterText: entry.schoolFooterText,
			schoolLocalMasterManagement: entry.schoolLocalMasterManagement,
		}
	}

	set(
		sub: string,
		apps: SwitcherApp[],
		schoolName: string | null = null,
		schoolFooterText: string | null = null,
		schoolLocalMasterManagement: boolean | null = null,
		now: number = Date.now(),
	): void {
		this.entries.set(sub, {
			expiresAt: now + APPS_CACHE_TTL_MS,
			apps,
			schoolName,
			schoolFooterText,
			schoolLocalMasterManagement,
		})
	}
}

/** Daftar aplikasi satu sub. Tidak pernah melempar. */
export async function fetchUserApps(
	config: GezyLoginConfig | null,
	sub: string | null,
	fetchFn: FetchFn = fetch,
	cache?: AppsCache,
): Promise<SwitcherResult> {
	const portal = portalUrl(config)
	if (config === null || !directoryConfigured(config) || sub === null) {
		return {
			apps: [],
			portal,
			source: 'fallback',
			schoolName: null,
			schoolFooterText: null,
			schoolLocalMasterManagement: null,
		}
	}
	const cached = cache?.get(sub)
	if (cached !== undefined && cached !== null) {
		return {
			apps: cached.apps,
			portal,
			source: 'directory',
			schoolName: cached.schoolName,
			schoolFooterText: cached.schoolFooterText,
			schoolLocalMasterManagement: cached.schoolLocalMasterManagement,
		}
	}
	try {
		const client = new DirectoryClient(config, fetchFn)
		const token = await client.requestToken()
		const body = await client.fetchUserApps(token, sub)
		const apps = parseAppsPayload(body, config.clientId)
		const school = parseSchoolPayload(body)
		cache?.set(
			sub,
			apps,
			school.name,
			school.footerText,
			school.localMasterManagement,
		)
		return {
			apps,
			portal,
			source: 'directory',
			schoolName: school.name,
			schoolFooterText: school.footerText,
			schoolLocalMasterManagement: school.localMasterManagement,
		}
	} catch (error) {
		console.error(
			'[apps] daftar aplikasi gagal dimuat:',
			error instanceof Error ? error.message : error,
		)
		return {
			apps: [],
			portal,
			source: 'fallback',
			schoolName: null,
			schoolFooterText: null,
			schoolLocalMasterManagement: null,
		}
	}
}
