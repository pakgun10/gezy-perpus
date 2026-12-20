/**
 * Nama sekolah + teks footer pusat GezyLogin (0.2.0).
 *
 * Sumber kebenaran adalah GezyLogin: server mengambilnya dari
 * Directory `GET /api/directory/school` dengan token
 * client_credentials scope directory:read (secret klien perpus).
 * Secret/token hanya di server; browser menerima nama jadi lewat
 * `GET /api/v1/school`.
 *
 * Kontrak pusat: `{"name":"...","footer_text":"..."}`; respons
 * apps pengguna juga memuat `school:{name,footer_text}` — kedua
 * bentuk dibaca defensif. Saklar kelola master lokal (0.6.0)
 * ikut menumpang respons yang sama sebagai
 * `local_master_management` (boolean): true = Aktif, false =
 * Baca-saja (data master dikelola di Panel Admin GezyLogin,
 * saklar diubah superadmin di Klien Aplikasi). Anggota
 * Gezy-Perpus hanya dari pusat — tidak ada buat/impor pengguna
 * lokal yang perlu dikunci, dan flag petugas murni lokal tidak
 * ikut terkunci; saklar dibaca + dicache + ditampilkan supaya
 * kliknya di GezyLogin tidak senyap. Field tidak ada / belum
 * pernah berhasil mengambil / pusat gagal -> Aktif.
 * Cache persisten di `app_settings`
 * (kunci school_name + school_footer_text +
 * local_master_management) supaya nama tetap
 * tampil saat pusat mati dan sesudah restart. Segarkan: saat
 * sinkronisasi (token yang sama), berkala TTL 6 jam, sesudah
 * login SSO, dan dari respons pengalih aplikasi. Pusat gagal ->
 * cache terakhir; belum pernah berhasil -> bawaan. Tidak pernah
 * kosong, tidak pernah melempar.
 */

import type { RowDataPacket } from 'mysql2/promise'
import type { GezyLoginConfig } from '../config.js'
import type { DbPool } from '../db/pool.js'
import {
	DirectoryClient,
	directoryConfigured,
	type FetchFn,
} from '../directory/client.js'

export const DEFAULT_SCHOOL_NAME = 'SMPN 1 Punggur'
export const DEFAULT_FOOTER_TEXT =
	'© 2026 GezyTech App · Dikembangkan oleh PakGun'

export const SCHOOL_NAME_SETTING_KEY = 'school_name'
export const SCHOOL_FOOTER_SETTING_KEY = 'school_footer_text'
/** Identitas lokal mode mandiri (0.7.0): dipakai hanya bila nama
 * pusat belum pernah tercache; tidak pernah menimpa pusat. */
export const LOCAL_SCHOOL_NAME_SETTING_KEY = 'local_school_name'
export const LOCAL_FOOTER_SETTING_KEY = 'local_footer_text'
export const LOCAL_MASTER_MANAGEMENT_SETTING_KEY = 'local_master_management'
export const SCHOOL_NAME_TTL_MS = 6 * 60 * 60 * 1000
export const SCHOOL_NAME_RETRY_MS = 15 * 60 * 1000

export interface SchoolNameResult {
	readonly name: string
	readonly footerText: string
	/** Saklar kelola master lokal yang kini berlaku (0.6.0). */
	readonly localMasterManagement: boolean
	readonly source: 'directory' | 'cache' | 'default'
}

export interface CentralSchoolProfile {
	readonly name: string | null
	readonly footerText: string | null
	/** Saklar dari pusat; null = field tidak ada/tak dikenal. */
	readonly localMasterManagement: boolean | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown, maxLength: number): string | null {
	if (typeof value !== 'string') return null
	const trimmed = value.trim().replace(/\s+/g, ' ').slice(0, maxLength)
	return trimmed === '' ? null : trimmed
}

function cleanName(value: unknown): string | null {
	return cleanText(value, 200)
}

/** Respons pusat -> profil bersih. Murni (diuji unit). */
export function parseSchoolPayload(body: unknown): CentralSchoolProfile {
	if (!isRecord(body)) {
		return { name: null, footerText: null, localMasterManagement: null }
	}
	const school = isRecord(body.school) ? body.school : null
	return {
		name:
			cleanName(body.name) ??
			(typeof body.school === 'string'
				? cleanName(body.school)
				: cleanName(school?.name)),
		footerText:
			cleanText(body.footer_text, 300) ?? cleanText(school?.footer_text, 300),
		localMasterManagement:
			typeof body.local_master_management === 'boolean'
				? body.local_master_management
				: typeof school?.local_master_management === 'boolean'
					? school.local_master_management
					: null,
	}
}

interface SettingRow extends RowDataPacket {
	setting_key: string
	setting_value: string
	updated_at: Date | string
}

interface SchoolCache {
	readonly name: string | null
	readonly footerText: string | null
	readonly localMasterManagement: boolean | null
	readonly localName: string | null
	readonly localFooterText: string | null
	readonly updatedAt: number
}

export class SchoolNameService {
	private lastAttemptAt = 0
	private readonly client: DirectoryClient | null

	constructor(
		private readonly pool: DbPool,
		private readonly config: GezyLoginConfig | null,
		fetchFn: FetchFn = fetch,
	) {
		// Mode mandiri: tidak ada pusat yang dihubungi.
		this.client =
			config === null || !config.integrated
				? null
				: new DirectoryClient(config, fetchFn)
	}

	private async readCache(): Promise<SchoolCache | null> {
		try {
			const [rows] = await this.pool.query<SettingRow[]>(
				'SELECT setting_key, setting_value, updated_at FROM app_settings WHERE setting_key IN (?, ?, ?, ?, ?)',
				[
					SCHOOL_NAME_SETTING_KEY,
					SCHOOL_FOOTER_SETTING_KEY,
					LOCAL_MASTER_MANAGEMENT_SETTING_KEY,
					LOCAL_SCHOOL_NAME_SETTING_KEY,
					LOCAL_FOOTER_SETTING_KEY,
				],
			)
			let name: string | null = null
			let footerText: string | null = null
			let localMasterManagement: boolean | null = null
			let localName: string | null = null
			let localFooterText: string | null = null
			let updatedAt = Number.POSITIVE_INFINITY
			for (const row of rows) {
				const at = new Date(row.updated_at).getTime()
				if (row.setting_key === SCHOOL_NAME_SETTING_KEY) {
					name = cleanName(row.setting_value)
					if (name !== null && Number.isFinite(at)) {
						updatedAt = Math.min(updatedAt, at)
					}
				} else if (row.setting_key === SCHOOL_FOOTER_SETTING_KEY) {
					footerText = cleanText(row.setting_value, 300)
					if (footerText !== null && Number.isFinite(at)) {
						updatedAt = Math.min(updatedAt, at)
					}
				} else if (row.setting_key === LOCAL_MASTER_MANAGEMENT_SETTING_KEY) {
					// Hanya nilai tegas tersimpan yang berarti; rusak -> belum tahu.
					localMasterManagement =
						row.setting_value === 'true'
							? true
							: row.setting_value === 'false'
								? false
								: null
					if (localMasterManagement !== null && Number.isFinite(at)) {
						updatedAt = Math.min(updatedAt, at)
					}
				} else if (row.setting_key === LOCAL_SCHOOL_NAME_SETTING_KEY) {
					localName = cleanName(row.setting_value)
				} else if (row.setting_key === LOCAL_FOOTER_SETTING_KEY) {
					localFooterText = cleanText(row.setting_value, 300)
				}
			}
			if (
				name === null &&
				footerText === null &&
				localMasterManagement === null &&
				localName === null &&
				localFooterText === null
			) {
				return null
			}
			return {
				name,
				footerText,
				localMasterManagement,
				localName,
				localFooterText,
				updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
			}
		} catch (error) {
			console.error(
				'[school] cache nama sekolah tidak bisa dibaca:',
				error instanceof Error ? error.message : error,
			)
			return null
		}
	}

	/** Simpan profil pusat; field kosong tidak menimpa cache. */
	async storeProfile(profile: CentralSchoolProfile): Promise<boolean> {
		const entries: [string, string][] = []
		const name = cleanName(profile.name)
		const footerText = cleanText(profile.footerText, 300)
		if (name !== null) entries.push([SCHOOL_NAME_SETTING_KEY, name])
		if (footerText !== null) {
			entries.push([SCHOOL_FOOTER_SETTING_KEY, footerText])
		}
		if (profile.localMasterManagement !== null) {
			entries.push([
				LOCAL_MASTER_MANAGEMENT_SETTING_KEY,
				String(profile.localMasterManagement),
			])
		}
		if (entries.length === 0) return false
		try {
			await this.pool.query(
				`INSERT INTO app_settings (setting_key, setting_value)
				 VALUES ${entries.map(() => '(?, ?)').join(', ')}
				 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
				entries.flat(),
			)
			return true
		} catch (error) {
			console.error(
				'[school] cache nama sekolah tidak bisa disimpan:',
				error instanceof Error ? error.message : error,
			)
			return false
		}
	}

	private fallback(cache: SchoolCache | null): SchoolNameResult {
		if (cache === null) {
			return {
				name: DEFAULT_SCHOOL_NAME,
				footerText: DEFAULT_FOOTER_TEXT,
				// Belum pernah tahu -> Aktif (perilaku lama).
				localMasterManagement: true,
				source: 'default',
			}
		}
		return {
			// Pusat menang; identitas lokal hanya mengisi kekosongan
			// (mode mandiri / pusat belum pernah terbaca).
			name: cache.name ?? cache.localName ?? DEFAULT_SCHOOL_NAME,
			footerText:
				cache.footerText ?? cache.localFooterText ?? DEFAULT_FOOTER_TEXT,
			// Hanya false tegas dari pusat yang berarti Baca-saja.
			localMasterManagement: cache.localMasterManagement !== false,
			source: 'cache',
		}
	}

	/** Simpan identitas sekolah lokal (mode mandiri, admin). */
	async storeLocalProfile(profile: {
		name?: string | null
		footerText?: string | null
	}): Promise<void> {
		const entries: [string, string][] = []
		const name = cleanName(profile.name)
		const footerText = cleanText(profile.footerText, 300)
		if (name !== null) entries.push([LOCAL_SCHOOL_NAME_SETTING_KEY, name])
		if (footerText !== null) {
			entries.push([LOCAL_FOOTER_SETTING_KEY, footerText])
		}
		if (entries.length === 0) return
		await this.pool.query(
			`INSERT INTO app_settings (setting_key, setting_value)
			 VALUES ${entries.map(() => '(?, ?)').join(', ')}
			 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
			entries.flat(),
		)
	}

	/**
	 * Ambil profil dari pusat memakai token Directory yang sudah ada
	 * (jalur sinkronisasi). write=false = simulasi, cache tidak
	 * diubah. Null bila gagal total; tidak pernah melempar.
	 */
	async refreshWithToken(
		token: string,
		write: boolean,
	): Promise<CentralSchoolProfile | null> {
		if (this.client === null) return null
		this.lastAttemptAt = Date.now()
		try {
			const body = await this.client.fetchSchool(token)
			const profile = parseSchoolPayload(body)
			if (
				profile.name === null &&
				profile.footerText === null &&
				profile.localMasterManagement === null
			) {
				return null
			}
			if (write) await this.storeProfile(profile)
			return profile
		} catch (error) {
			console.error(
				'[school] nama sekolah pusat gagal diambil:',
				error instanceof Error ? error.message : error,
			)
			return null
		}
	}

	/** Penyegaran paksa (login, interval, awal server). */
	async refresh(): Promise<SchoolNameResult> {
		const cache = await this.readCache()
		if (
			this.config === null ||
			this.client === null ||
			!directoryConfigured(this.config)
		) {
			return this.fallback(cache)
		}
		this.lastAttemptAt = Date.now()
		try {
			const token = await this.client.requestToken()
			const profile = await this.refreshWithToken(token, true)
			if (profile !== null) {
				return {
					name:
						profile.name ??
						cache?.name ??
						cache?.localName ??
						DEFAULT_SCHOOL_NAME,
					footerText:
						profile.footerText ??
						cache?.footerText ??
						cache?.localFooterText ??
						DEFAULT_FOOTER_TEXT,
					localMasterManagement:
						(profile.localMasterManagement ?? cache?.localMasterManagement) !==
						false,
					source: 'directory',
				}
			}
		} catch (error) {
			console.error(
				'[school] nama sekolah pusat gagal diambil:',
				error instanceof Error ? error.message : error,
			)
		}
		return this.fallback(cache)
	}

	/** Nama + footer sekarang; cache segar langsung dipakai. */
	async current(now: number = Date.now()): Promise<SchoolNameResult> {
		const cache = await this.readCache()
		if (cache !== null && now - cache.updatedAt < SCHOOL_NAME_TTL_MS) {
			return this.fallback(cache)
		}
		if (now - this.lastAttemptAt < SCHOOL_NAME_RETRY_MS) {
			return this.fallback(cache)
		}
		return this.refresh()
	}
}
