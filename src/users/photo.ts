/**
 * Foto profil pengguna (0.10.0) — salinan lokal foto pusat GezyLogin.
 *
 * Kontrak pusat yang sudah ada (GezyLogin 1.45.0): Directory
 * mengirim penanda `has_photo` + `photo_updated_at` pada daftar
 * guru/murid/staf dan berkas WebP (maks 200 KB) lewat
 * GET /api/directory/users/:sub/photo untuk klien confidential
 * directory:read. Sinkronisasi Directory menyalin berkasnya ke
 * tabel user_photos (migrasi 008) hanya bila penandanya berubah.
 *
 * Klaim `picture` SSO (kontrak GezyLogin 1.51.0,
 * docs/integrasi-klien.md §7i): URL absolut
 * {issuer}/api/directory/users/{sub}/photo?v={epoch} atau null
 * bila belum berfoto, disertai `picture_updated_at` ISO (waktu
 * foto terakhir diganti atau dihapus; null bila belum pernah).
 * `picture` BUKAN URL publik untuk <img>: berkas diambil
 * server-ke-server dengan token client_credentials
 * directory:read, disalin lokal, dan salinan lokal itulah yang
 * disajikan. Perbarui hanya bila picture_updated_at berubah;
 * picture null menghapus salinan asal pusat. Klaim yang tidak
 * ada sama sekali (GezyLogin lama) tidak mengubah apa pun, dan
 * URL hanya diambil bila origin-nya sama dengan issuer/directory
 * base GezyLogin (token tidak pernah dikirim ke origin lain).
 *
 * Aturan asal foto (keputusan Pak Gun 23 Des 2026): foto lokal lama
 * tidak ditimpa/dihapus diam-diam sebelum pengguna mengatur foto
 * di pusat. Karena itu:
 * - pusat belum punya foto (has_photo=false / picture kosong):
 *   foto lokal dipertahankan, kecuali salinan itu memang berasal
 *   dari pusat (source='pusat') — penghapusan di pusat diteruskan.
 * - pusat punya foto: salinan lokal diperbarui dari pusat.
 * - field penanda tidak dikirim sama sekali (GezyLogin lama):
 *   tidak ada yang diubah.
 *
 * Mode mandiri tetap jalan: tanpa GezyLogin tidak ada yang
 * mengunduh apa pun; foto lokal yang sudah ada tetap dilayani,
 * yang belum ada tampil sebagai inisial.
 */

import type { RowDataPacket } from 'mysql2/promise'
import type { DbPool } from '../db/pool.js'

/** Batas salinan foto lokal; pusat membatasi 200 KB, beri margin. */
export const USER_PHOTO_MAX_BYTES = 512 * 1024

export type PhotoSource = 'pusat' | 'lokal'

export interface PhotoMeta {
	readonly userId: number
	readonly mime: string
	readonly source: PhotoSource
	readonly centralUpdatedAt: string | null
	readonly pictureRef: string | null
	readonly updatedAt: Date
}

interface PhotoMetaRow extends RowDataPacket {
	user_id: number
	mime: string
	source: PhotoSource
	central_updated_at: string | null
	picture_ref: string | null
	updated_at: Date
}

const META_COLUMNS =
	'user_id, mime, source, central_updated_at, picture_ref, updated_at'

function toMeta(row: PhotoMetaRow): PhotoMeta {
	return {
		userId: Number(row.user_id),
		mime: row.mime,
		source: row.source,
		centralUpdatedAt: row.central_updated_at,
		pictureRef: row.picture_ref,
		updatedAt: row.updated_at,
	}
}

/** Metadata foto lokal satu pengguna (tanpa blob), atau null. */
export async function getPhotoMeta(
	pool: DbPool,
	userId: number,
): Promise<PhotoMeta | null> {
	const [rows] = await pool.query<PhotoMetaRow[]>(
		`SELECT ${META_COLUMNS} FROM user_photos WHERE user_id = ?`,
		[userId],
	)
	return rows[0] === undefined ? null : toMeta(rows[0])
}

/** Metadata foto banyak pengguna sekaligus (fase foto sinkronisasi). */
export async function getPhotoMetas(
	pool: DbPool,
	userIds: readonly number[],
): Promise<Map<number, PhotoMeta>> {
	const hasil = new Map<number, PhotoMeta>()
	if (userIds.length === 0) return hasil
	const [rows] = await pool.query<PhotoMetaRow[]>(
		`SELECT ${META_COLUMNS} FROM user_photos WHERE user_id IN (?)`,
		[[...userIds]],
	)
	for (const row of rows) hasil.set(Number(row.user_id), toMeta(row))
	return hasil
}

/** Berkas foto lokal untuk dilayani ke pemiliknya, atau null. */
export async function getPhotoBytes(
	pool: DbPool,
	userId: number,
): Promise<{ bytes: Buffer; mime: string; updatedAt: Date } | null> {
	const [rows] = await pool.query<
		(RowDataPacket & { data: Buffer; mime: string; updated_at: Date })[]
	>('SELECT data, mime, updated_at FROM user_photos WHERE user_id = ?', [
		userId,
	])
	const row = rows[0]
	if (row === undefined) return null
	return { bytes: row.data, mime: row.mime, updatedAt: row.updated_at }
}

/**
 * URL foto header untuk /auth/me: null bila belum ada foto lokal
 * (klien menampilkan inisial). Penanda versi dari updated_at
 * supaya browser tidak menampilkan foto lama sesudah diganti.
 */
export function photoUrlFor(meta: PhotoMeta | null): string | null {
	if (meta === null) return null
	return `/auth/me/photo?v=${meta.updatedAt.getTime()}`
}

/**
 * Kenali format gambar dari magic bytes; null bila bukan
 * WebP/PNG/JPEG. SVG sengaja ditolak (bisa membawa skrip) dan
 * Content-Type dari pusat tidak dipercaya begitu saja.
 */
export function sniffPhotoMime(bytes: Uint8Array): string | null {
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 && // R
		bytes[1] === 0x49 && // I
		bytes[2] === 0x46 && // F
		bytes[3] === 0x46 && // F
		bytes[8] === 0x57 && // W
		bytes[9] === 0x45 && // E
		bytes[10] === 0x42 && // B
		bytes[11] === 0x50 // P
	) {
		return 'image/webp'
	}
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47
	) {
		return 'image/png'
	}
	if (
		bytes.length >= 3 &&
		bytes[0] === 0xff &&
		bytes[1] === 0xd8 &&
		bytes[2] === 0xff
	) {
		return 'image/jpeg'
	}
	return null
}

/** Validasi berkas foto sebelum disimpan; kembalikan mime-nya. */
export function validatePhotoBytes(bytes: Uint8Array): string {
	if (bytes.byteLength === 0) throw new Error('Berkas foto kosong.')
	if (bytes.byteLength > USER_PHOTO_MAX_BYTES) {
		throw new Error(
			`Berkas foto melebihi ${Math.round(USER_PHOTO_MAX_BYTES / 1024)} KB.`,
		)
	}
	const mime = sniffPhotoMime(bytes)
	if (mime === null) {
		throw new Error('Berkas foto bukan gambar WebP/PNG/JPEG.')
	}
	return mime
}

/** Simpan/perbarui salinan foto dari pusat untuk satu pengguna. */
export async function storeCentralPhoto(
	pool: DbPool,
	userId: number,
	bytes: Uint8Array,
	penanda: { centralUpdatedAt?: string | null; pictureRef?: string | null },
): Promise<void> {
	const mime = validatePhotoBytes(bytes)
	await pool.query(
		`INSERT INTO user_photos
			(user_id, data, mime, source, central_updated_at, picture_ref)
		 VALUES (?, ?, ?, 'pusat', ?, ?)
		 ON DUPLICATE KEY UPDATE
			data = VALUES(data),
			mime = VALUES(mime),
			source = 'pusat',
			central_updated_at = COALESCE(VALUES(central_updated_at), central_updated_at),
			picture_ref = COALESCE(VALUES(picture_ref), picture_ref)`,
		[
			userId,
			Buffer.from(bytes),
			mime,
			penanda.centralUpdatedAt ?? null,
			penanda.pictureRef ?? null,
		],
	)
}

/**
 * Hapus salinan foto HANYA bila asalnya dari pusat (penghapusan
 * foto di pusat diteruskan). Foto lokal tidak pernah dihapus di
 * sini. Mengembalikan true bila ada baris yang terhapus.
 */
export async function deleteCentralPhotoCopy(
	pool: DbPool,
	userId: number,
): Promise<boolean> {
	const [result] = await pool.query(
		"DELETE FROM user_photos WHERE user_id = ? AND source = 'pusat'",
		[userId],
	)
	return (result as { affectedRows?: number }).affectedRows === 1
}

export type PhotoSyncDecision =
	'unduh' | 'hapus-salinan-pusat' | 'pertahankan' | 'sudah-sama'

/**
 * Keputusan sinkronisasi satu foto dari penanda Directory.
 * `hasPhoto` undefined = field tidak dikirim pusat (GezyLogin
 * lama) -> tidak mengubah apa pun.
 */
export function decideCentralPhoto(input: {
	hasPhoto: boolean | undefined
	centralUpdatedAt: string | null | undefined
	local: PhotoMeta | null
}): PhotoSyncDecision {
	if (input.hasPhoto === undefined) return 'pertahankan'
	if (!input.hasPhoto) {
		return input.local?.source === 'pusat'
			? 'hapus-salinan-pusat'
			: 'pertahankan'
	}
	if (
		input.local?.source === 'pusat' &&
		input.centralUpdatedAt != null &&
		input.local.centralUpdatedAt === input.centralUpdatedAt
	) {
		return 'sudah-sama'
	}
	return 'unduh'
}

/**
 * Selesaikan nilai klaim picture menjadi URL yang boleh diambil:
 * absolut atau relatif terhadap issuer, origin wajib sama dengan
 * issuer/directory base. Selain itu null (tidak diambil).
 */
export function resolvePictureUrl(
	picture: string | null | undefined,
	bases: readonly string[],
): string | null {
	const raw = typeof picture === 'string' ? picture.trim() : ''
	if (raw === '') return null
	for (const base of bases) {
		if (!base) continue
		try {
			const url = new URL(raw, base.endsWith('/') ? base : `${base}/`)
			const baseUrl = new URL(base)
			if (url.origin === baseUrl.origin && /^https?:$/.test(url.protocol)) {
				return url.toString()
			}
		} catch {
			// base tidak sah: coba base berikutnya
		}
	}
	return null
}

export type FetchPhotoFn = (
	url: string,
	init?: RequestInit,
) => Promise<Response>

export type FetchPhotoResult =
	| { status: 'ok'; bytes: Uint8Array }
	| { status: 'tidak-ada' }
	| { status: 'gagal' }

/**
 * Ambil berkas foto dari pusat (best-effort, kontrak §7i): 404 =
 * pengguna belum berfoto ('tidak-ada'), kegagalan lain 'gagal' —
 * keduanya tidak pernah menggagalkan login/sinkronisasi. Token
 * client_credentials hanya dikirim ke URL yang sudah lolos
 * pemeriksaan origin oleh pemanggil.
 */
export async function fetchPhotoBytes(
	fetchFn: FetchPhotoFn,
	url: string,
	token: string,
	timeoutMs = 10_000,
): Promise<FetchPhotoResult> {
	try {
		const res = await fetchFn(url, {
			headers: { authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(timeoutMs),
		})
		if (res.status === 404) return { status: 'tidak-ada' }
		if (!res.ok) return { status: 'gagal' }
		const bytes = new Uint8Array(await res.arrayBuffer())
		validatePhotoBytes(bytes)
		return { status: 'ok', bytes }
	} catch {
		return { status: 'gagal' }
	}
}

/**
 * Segarkan salinan foto pengguna yang baru login SSO dari klaim
 * picture (best-effort, tidak pernah melempar; kontrak §7i):
 * - klaim tidak ada (undefined, GezyLogin lama): tidak diubah;
 * - picture null: salinan asal pusat dihapus (foto lokal lama
 *   yang belum pernah diatur di pusat tetap dipertahankan);
 * - picture terisi: unduh server-ke-server dengan token
 *   client_credentials hanya bila picture_updated_at berubah.
 *   Tanpa secret klien (token null) penyalinan dilewati —
 *   sinkronisasi Directory yang menyalinnya nanti.
 */
export async function refreshPhotoFromPicture(
	pool: DbPool,
	input: {
		userId: number
		picture: string | null | undefined
		pictureUpdatedAt?: string | null
		bases: readonly string[]
		getToken: () => Promise<string | null>
		fetchFn: FetchPhotoFn
	},
): Promise<'diperbarui' | 'sudah-sama' | 'dihapus' | 'dilewati' | 'gagal'> {
	try {
		if (input.picture === undefined) return 'dilewati'
		if (input.picture === null) {
			return (await deleteCentralPhotoCopy(pool, input.userId))
				? 'dihapus'
				: 'dilewati'
		}
		const picture = input.picture.trim()
		if (picture === '') return 'dilewati'
		const local = await getPhotoMeta(pool, input.userId)
		if (local?.source === 'pusat') {
			if (
				input.pictureUpdatedAt != null &&
				local.centralUpdatedAt === input.pictureUpdatedAt
			) {
				return 'sudah-sama'
			}
			if (input.pictureUpdatedAt == null && local.pictureRef === picture) {
				return 'sudah-sama'
			}
		}
		const url = resolvePictureUrl(picture, input.bases)
		if (url === null) return 'gagal'
		const token = await input.getToken().catch(() => null)
		if (token === null || token === '') return 'gagal'
		const hasil = await fetchPhotoBytes(input.fetchFn, url, token)
		if (hasil.status === 'tidak-ada') {
			return (await deleteCentralPhotoCopy(pool, input.userId))
				? 'dihapus'
				: 'dilewati'
		}
		if (hasil.status !== 'ok') return 'gagal'
		await storeCentralPhoto(pool, input.userId, hasil.bytes, {
			centralUpdatedAt: input.pictureUpdatedAt ?? null,
			pictureRef: picture,
		})
		return 'diperbarui'
	} catch {
		return 'gagal'
	}
}
