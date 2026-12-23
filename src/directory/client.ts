/**
 * Klien Directory GezyLogin (0.2.0).
 *
 * Token client_credentials (scope directory:read) memakai
 * GEZYLOGIN_CLIENT_SECRET dari env saja. Secret kosong = belum
 * dikonfigurasi: sinkronisasi/pengalih aplikasi/nama sekolah pusat
 * melaporkan keadaan itu, SSO tetap jalan dengan PKCE saja.
 * Secret dan token hanya hidup di server — tidak pernah dikirim ke
 * browser dan tidak pernah dicatat di log/pesan galat.
 *
 * Endpoint mengikuti pola GezyKBM yang sudah terbukti:
 * - GET /api/directory/school
 * - GET /api/directory/users/:sub/apps
 * - GET /api/directory/periods/active
 * - GET /api/directory/classes?period_id=
 * - GET /api/directory/teachers?period_id=
 * - GET /api/directory/staff (app_admin berlingkup klien ini ikut,
 *   peran efektif admin; untuk app_admin non-mengajar, 0.8.0)
 * - GET /api/directory/student-enrollments?period_id=
 * - GET /api/directory/classes/:id/students
 * - GET /api/directory/users/:sub
 * Mapel dan penugasan mengajar tidak diambil: tidak dipakai
 * sirkulasi perpustakaan.
 *
 * Semua respons dibaca defensif: bentuk asing menjadi nilai kosong/
 * null per field, tidak ditebak dan tidak melempar kecuali token
 * atau HTTP-nya sendiri gagal.
 */

import type { GezyLoginConfig } from '../config.js'
import { type FetchPhotoResult, fetchPhotoBytes } from '../users/photo.js'

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

export class DirectoryError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'DirectoryError'
	}
}

/** Petunjuk persis saat secret belum diisi (ditampilkan di Pengaturan). */
export const SYNC_NOT_CONFIGURED_HINT =
	'Sinkronisasi belum dikonfigurasi: GEZYLOGIN_CLIENT_SECRET kosong. ' +
	'Urutan yang benar: (1) deploy Gezy-Perpus 0.2.0 dulu (callback SSO ' +
	'mengirim client_secret bila env terisi), (2) di Panel Admin ' +
	'GezyLogin -> Daftar Klien -> perpus, jadikan klien confidential ' +
	'dan buat secret, (3) salin secret itu ke .env Gezy-Perpus ' +
	'sebagai GEZYLOGIN_CLIENT_SECRET, (4) restart layanan ' +
	'gezyperpus, lalu buka lagi halaman ini. Jangan membalik ' +
	'urutannya: klien confidential wajib mengirim secret saat tukar ' +
	'code, jadi menjadikannya confidential sebelum aplikasi ' +
	'mengirim secret akan memutus login SSO.'

export function directoryConfigured(config: GezyLoginConfig): boolean {
	// Mode mandiri (0.7.0) tidak pernah menyinkronkan apa pun.
	return config.integrated && config.clientSecret.length > 0
}

// ---------------------------------------------------------------------------
// Bentuk data Directory (sesudah parsing defensif)
// ---------------------------------------------------------------------------

export interface DirectoryPeriod {
	readonly id: number
	readonly academicYear: string
	readonly semester: string
	readonly startsOn: string | null
	readonly endsOn: string | null
}

export interface DirectoryClass {
	readonly id: number
	readonly periodId: number | null
	readonly code: string
	readonly name: string
	readonly wali: DirectoryPersonRef | null
}

export interface DirectoryPersonRef {
	readonly sub: string
	readonly name: string
	readonly username: string
	readonly phone?: string | null
	/**
	 * Penanda foto pusat (0.10.0, kontrak GezyLogin 1.51.0 §7i).
	 * undefined = field tidak dikirim pusat (GezyLogin lama) —
	 * salinan lokal tidak diubah. picture null = belum berfoto.
	 */
	readonly hasPhoto?: boolean
	readonly photoUpdatedAt?: string | null
	readonly picture?: string | null
	readonly pictureUpdatedAt?: string | null
}

export interface DirectoryTeacher extends DirectoryPersonRef {
	readonly nip: string | null
}

export interface DirectoryEnrollment {
	readonly id: number
	readonly studentUserId: number
	readonly classId: number
	readonly classCode: string | null
	readonly studentName: string | null
	readonly leftAt: string | null
	readonly phone?: string | null
}

export interface DirectoryClassStudent extends DirectoryPersonRef {
	readonly nis: string | null
}

export interface DirectoryProfile {
	readonly sub: string
	readonly name: string
	readonly username: string
	readonly roles: readonly string[]
	readonly status: string | null
	readonly school: string | null
	/** undefined = field tidak dikirim pusat (nomor lokal dipertahankan). */
	readonly phone?: string | null
	readonly identities: readonly { type: string; value: string }[]
	readonly parents: readonly DirectoryPersonRef[]
	/** Penanda foto pusat (0.10.0 §7i); undefined = tidak dikirim. */
	readonly hasPhoto?: boolean
	readonly photoUpdatedAt?: string | null
	readonly picture?: string | null
	readonly pictureUpdatedAt?: string | null
}

// ---------------------------------------------------------------------------
// Pembantu parsing defensif
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asArray(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) return []
	return value.filter(isRecord)
}

function num(value: unknown): number | null {
	if (typeof value === 'number' && Number.isFinite(value)) return value
	if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
		return Number(value.trim())
	}
	return null
}

function str(value: unknown): string | null {
	if (typeof value !== 'string') return null
	const trimmed = value.trim()
	return trimmed === '' ? null : trimmed
}

function dateStr(value: unknown): string | null {
	const s = str(value)
	if (s === null) return null
	return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null
}

/** phone hanya disertakan bila field-nya memang ada di respons. */
function phoneField(record: Record<string, unknown>): {
	phone?: string | null
} {
	if (!Object.hasOwn(record, 'phone')) return {}
	return { phone: str(record.phone) }
}

function parsePersonRef(value: unknown): DirectoryPersonRef | null {
	if (!isRecord(value)) return null
	const sub =
		str(value.sub) ?? (num(value.sub) !== null ? String(value.sub) : null)
	const name = str(value.name)
	const username = str(value.username)
	if (sub === null || name === null || username === null) return null
	return { sub, name, username, ...phoneField(value), ...photoFields(value) }
}

/** Field foto hanya disertakan bila memang ada di respons pusat. */
function photoFields(record: Record<string, unknown>): {
	hasPhoto?: boolean
	photoUpdatedAt?: string | null
	picture?: string | null
	pictureUpdatedAt?: string | null
} {
	if (
		!Object.hasOwn(record, 'has_photo') &&
		!Object.hasOwn(record, 'picture')
	) {
		return {}
	}
	const picture =
		typeof record.picture === 'string'
			? record.picture
			: record.picture === null
				? null
				: undefined
	return {
		hasPhoto: Object.hasOwn(record, 'has_photo')
			? record.has_photo === true || record.has_photo === 1
			: picture != null,
		photoUpdatedAt:
			typeof record.photo_updated_at === 'string'
				? record.photo_updated_at
				: null,
		...(picture !== undefined ? { picture } : {}),
		pictureUpdatedAt:
			typeof record.picture_updated_at === 'string'
				? record.picture_updated_at
				: null,
	}
}

export function parsePeriod(value: unknown): DirectoryPeriod | null {
	if (!isRecord(value)) return null
	const id = num(value.id)
	const academicYear = str(value.academic_year)
	const semester = str(value.semester)
	if (id === null || academicYear === null || semester === null) return null
	return {
		id,
		academicYear,
		semester,
		startsOn: dateStr(value.starts_on),
		endsOn: dateStr(value.ends_on),
	}
}

export function parseClasses(value: unknown): DirectoryClass[] {
	const out: DirectoryClass[] = []
	for (const row of asArray(value)) {
		const id = num(row.id)
		const code = str(row.code)
		if (id === null || code === null) continue
		out.push({
			id,
			periodId: num(row.period_id),
			code,
			name: str(row.name) ?? code,
			wali: parsePersonRef(row.wali),
		})
	}
	return out
}

export function parseTeachers(value: unknown): DirectoryTeacher[] {
	const out: DirectoryTeacher[] = []
	for (const row of asArray(value)) {
		const person = parsePersonRef(row)
		if (person === null) continue
		out.push({ ...person, nip: str(row.nip) })
	}
	return out
}

export function parseEnrollments(value: unknown): DirectoryEnrollment[] {
	const out: DirectoryEnrollment[] = []
	for (const row of asArray(value)) {
		const id = num(row.id)
		const studentUserId = num(row.student_user_id)
		const classId = num(row.class_id)
		if (id === null || studentUserId === null || classId === null) continue
		out.push({
			id,
			studentUserId,
			classId,
			classCode: str(row.class_code),
			studentName: str(row.student_nama) ?? str(row.student_name),
			leftAt: str(row.left_at),
			...phoneField(row),
		})
	}
	return out
}

export function parseClassStudents(value: unknown): DirectoryClassStudent[] {
	const out: DirectoryClassStudent[] = []
	for (const row of asArray(value)) {
		const person = parsePersonRef(row)
		if (person === null) continue
		out.push({ ...person, nis: str(row.nis) })
	}
	return out
}

export function parseProfile(value: unknown): DirectoryProfile | null {
	if (!isRecord(value)) return null
	const person = parsePersonRef(value)
	if (person === null) return null
	const roles = Array.isArray(value.roles)
		? value.roles.filter((r): r is string => typeof r === 'string')
		: []
	const identities = asArray(value.identities)
		.map((i) => ({ type: str(i.type) ?? '', value: str(i.value) ?? '' }))
		.filter((i) => i.type !== '' && i.value !== '')
	const parents = asArray(value.parents)
		.map((p) => parsePersonRef(p))
		.filter((p): p is DirectoryPersonRef => p !== null)
	return {
		...person,
		roles,
		status: str(value.status),
		school: str(value.school),
		identities,
		parents,
	}
}

// ---------------------------------------------------------------------------
// Klien HTTP
// ---------------------------------------------------------------------------

const FETCH_TIMEOUT_MS = 15_000

function isTimeoutError(e: unknown): boolean {
	return (
		e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
	)
}

export class DirectoryClient {
	private readonly config: GezyLoginConfig
	private readonly fetchFn: FetchFn

	constructor(config: GezyLoginConfig, fetchFn: FetchFn = fetch) {
		this.config = config
		this.fetchFn = fetchFn
	}

	get configured(): boolean {
		return directoryConfigured(this.config)
	}

	/** Token client_credentials scope directory:read. */
	async requestToken(): Promise<string> {
		if (!this.configured) {
			throw new DirectoryError(SYNC_NOT_CONFIGURED_HINT)
		}
		let res: Response
		try {
			res = await this.fetchFn(this.config.tokenUrl, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					grant_type: 'client_credentials',
					client_id: this.config.clientId,
					client_secret: this.config.clientSecret,
					scope: 'directory:read',
				}),
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			})
		} catch (e) {
			throw new DirectoryError(
				isTimeoutError(e)
					? 'GezyLogin tidak menjawab dalam 15 detik saat meminta token Directory. Coba lagi sebentar lagi.'
					: 'GezyLogin tidak bisa dihubungi. Periksa koneksi dan GEZYLOGIN_ISSUER, lalu coba lagi.',
			)
		}
		const body: unknown = await res.json().catch(() => null)
		const token = isRecord(body) ? str(body.access_token) : null
		if (!res.ok || token === null) {
			throw new DirectoryError(
				'GezyLogin menolak kredensial Directory (client_id/secret tidak cocok atau klien perpus bukan confidential). Periksa GEZYLOGIN_CLIENT_SECRET dan jenis klien perpus di Panel Admin GezyLogin.',
			)
		}
		return token
	}

	/** GET Directory mentah; galat tidak memuat secret/token. */
	async get(token: string, path: string): Promise<unknown> {
		let res: Response
		try {
			res = await this.fetchFn(`${this.config.directoryBaseUrl}${path}`, {
				headers: { authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			})
		} catch (e) {
			throw new DirectoryError(
				isTimeoutError(e)
					? `Directory API tidak menjawab dalam 15 detik untuk ${path}.`
					: `Directory API tidak bisa dihubungi untuk ${path}.`,
			)
		}
		const body: unknown = await res.json().catch(() => null)
		if (!res.ok) {
			const detail =
				isRecord(body) && typeof body.error === 'string' ? body.error : ''
			throw new DirectoryError(
				`Directory API menolak ${path}: ${res.status} ${detail}`.trim(),
			)
		}
		return body
	}

	async fetchSchool(token: string): Promise<unknown> {
		return this.get(token, '/api/directory/school')
	}

	async fetchUserApps(token: string, sub: string): Promise<unknown> {
		return this.get(
			token,
			`/api/directory/users/${encodeURIComponent(sub)}/apps`,
		)
	}

	async fetchActivePeriod(token: string): Promise<DirectoryPeriod | null> {
		const body = await this.get(token, '/api/directory/periods/active')
		return parsePeriod(isRecord(body) ? body.period : null)
	}

	async fetchClasses(
		token: string,
		periodId: number,
	): Promise<DirectoryClass[]> {
		const body = await this.get(
			token,
			`/api/directory/classes?period_id=${periodId}`,
		)
		return parseClasses(isRecord(body) ? body.classes : null)
	}

	async fetchTeachers(
		token: string,
		periodId: number,
	): Promise<DirectoryTeacher[]> {
		const body = await this.get(
			token,
			`/api/directory/teachers?period_id=${periodId}`,
		)
		return parseTeachers(isRecord(body) ? body.teachers : null)
	}

	/**
	 * Daftar staf pusat; untuk klien ini app_admin berlingkup
	 * Gezy-Perpus ikut dengan peran efektif "admin" (0.8.0) walau
	 * tidak mengajar. Bentuk baris sama profil Directory.
	 */
	async fetchStaff(token: string): Promise<DirectoryProfile[]> {
		const body = await this.get(token, '/api/directory/staff')
		const rows = isRecord(body) && Array.isArray(body.staff) ? body.staff : []
		const hasil: DirectoryProfile[] = []
		for (const row of rows) {
			const profile = parseProfile(row)
			if (profile !== null) hasil.push(profile)
		}
		return hasil
	}

	async fetchEnrollments(
		token: string,
		periodId: number,
	): Promise<DirectoryEnrollment[]> {
		const body = await this.get(
			token,
			`/api/directory/student-enrollments?period_id=${periodId}`,
		)
		return parseEnrollments(isRecord(body) ? body.enrollments : null)
	}

	async fetchClassStudents(
		token: string,
		classId: number,
	): Promise<DirectoryClassStudent[]> {
		const body = await this.get(
			token,
			`/api/directory/classes/${classId}/students`,
		)
		return parseClassStudents(isRecord(body) ? body.students : null)
	}

	/**
	 * Berkas foto pengguna (kontrak §7i): server-ke-server token
	 * client_credentials directory:read. 404 = belum berfoto.
	 */
	async fetchUserPhoto(token: string, sub: string): Promise<FetchPhotoResult> {
		return fetchPhotoBytes(
			this.fetchFn,
			`${this.config.directoryBaseUrl}/api/directory/users/${encodeURIComponent(sub)}/photo`,
			token,
		)
	}

	async fetchProfile(
		token: string,
		sub: string,
	): Promise<DirectoryProfile | null> {
		const body = await this.get(
			token,
			`/api/directory/users/${encodeURIComponent(sub)}`,
		)
		return parseProfile(isRecord(body) ? body.user : null)
	}
}

/** Jalankan fn per item dengan batas konkurensi, urutan hasil dipertahankan. */
export async function mapPool<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length)
	let next = 0
	const workers = Array.from(
		{ length: Math.max(1, Math.min(concurrency, items.length)) },
		async () => {
			while (next < items.length) {
				const i = next++
				results[i] = await fn(items[i] as T)
			}
		},
	)
	await Promise.all(workers)
	return results
}
