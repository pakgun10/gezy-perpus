/**
 * Sinkronisasi data master GezyLogin -> Gezy-Perpus (0.2.0).
 *
 * Satu arah pusat -> lokal, cakupan ramping perpustakaan: periode
 * aktif, kelas + wali, guru, murid, enrolmen aktif, nomor phone.
 * Mapel dan penugasan mengajar TIDAK disinkronkan. Tidak ada
 * tulisan apa pun ke GezyLogin. Butuh klien confidential +
 * GEZYLOGIN_CLIENT_SECRET; tanpa secret sinkronisasi melaporkan
 * "belum dikonfigurasi" dan SSO tetap jalan dengan PKCE saja.
 *
 * Arsitektur: `planSync` murni — snapshot lokal + data pusat ->
 * daftar aksi tulis + laporan dibuat/diperbarui/dilewati/gagal +
 * Baris Gagal + catatan. Simulasi (dry-run) memakai rencana yang
 * sama persis lalu tidak menjalankan aksinya; Terapkan menjalankan
 * aksi baris-per-baris di latar belakang. Pemisahan ini membuat
 * seluruh keputusan diff bisa diuji unit tanpa MariaDB.
 *
 * Aturan yang dijaga:
 * - Murid/guru (termasuk petugas) yang hilang dari pusat
 *   dinonaktifkan (status deactivated, sesi dicabut, enrolmen
 *   moved), TIDAK dihapus — riwayat pinjaman tetap utuh.
 * - Admin lokal murni (central_user_id NULL, tidak pernah tertaut
 *   pusat) tidak pernah disentuh; admin tertaut pusat yang hilang
 *   dari daftar guru dicatat saja, tidak dinonaktifkan (menghindari
 *   terkunci keluar; daftar guru pusat tidak memuat semua admin).
 * - Peran mengikuti peran efektif pusat (0.8.0): app_admin
 *   berlingkup Gezy-Perpus naik admin, lingkup dicabut turun
 *   kembali ke peran lokal yang dipin (role_override_role, mis.
 *   flag petugas utuh) dan sesi lamanya dicabut. Penurunan admin
 *   aktif terakhir ditahan + dicatat. App_admin non-mengajar
 *   ditarik lewat /api/directory/staff.
 * - Enrolmen term aktif dibuat/dipastikan -> enrolmen aktif term
 *   lain murid itu ditutup jadi moved (0.9.0), supaya pinjaman/
 *   anggota/laporan tidak tampil dobel sesudah ganti semester;
 *   baris enrolmen lama tetap tersimpan sebagai riwayat. Sesudah
 *   terapkan, reservasi menunggu/siap anggota nonaktif dibatalkan
 *   (antrean diteruskan ke anggota aktif berikutnya).
 * - Pengguna pusat nonaktif yang belum ada lokal dilewati +
 *   dicatat, tidak dibuatkan baris (pola GezyRaport 1.1.3);
 *   turunan-nya tidak lahir yatim: enrolmen murid tidak dibuat,
 *   kelas tidak ditunjuk wali guru nonaktif. Yang sudah ada lokal
 *   ditandai deactivated + sesi dicabut, enrolmen aktifnya
 *   ditutup moved (tidak dihidupkan lagi oleh enrolmen pusat
 *   yang masih terbuka), riwayat pinjaman utuh (0.9.4).
 * - Orang tua tidak disinkronkan (tidak ada peran ortu lokal).
 * - Data kerja perpustakaan tidak pernah disentuh sinkronisasi.
 */

import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { effectiveLocalRole, type Role } from '../auth/gezylogin.js'
import { cancelReservationsOfDeactivatedMembers } from '../circulation/service.js'
import type { GezyLoginConfig } from '../config.js'
import type { DbPool } from '../db/pool.js'
import {
	decideCentralPhoto,
	deleteCentralPhotoCopy,
	getPhotoMetas,
	storeCentralPhoto,
} from '../users/photo.js'
import {
	type DirectoryClass,
	DirectoryClient,
	type DirectoryEnrollment,
	type DirectoryPeriod,
	type DirectoryProfile,
	type FetchFn,
	mapPool,
} from './client.js'

export type CentralRole = 'admin' | 'guru' | 'murid'

// ---------------------------------------------------------------------------
// Pemetaan murni
// ---------------------------------------------------------------------------

const ROMAN_BY_LEVEL: Record<number, string> = {
	7: 'VII',
	8: 'VIII',
	9: 'IX',
}
const LEVEL_BY_ROMAN: Record<string, number> = { VII: 7, VIII: 8, IX: 9 }

/**
 * Kode kelas pusat -> bentuk lokal. Menerima "7.1", "7-1", "7/1",
 * "VII-1", "Kelas 7.1". Nama lokal "VII-1" untuk tingkat 7-9,
 * tingkat lain "Kelas 10-1" apa adanya dari angka (grade_level
 * tetap angka). Bentuk tak dikenal -> null (Baris Gagal).
 */
export function parseCentralClassCode(
	code: string | null | undefined,
): { gradeLevel: number; name: string } | null {
	const s = String(code ?? '')
		.trim()
		.toUpperCase()
		.replace(/^KELAS\s+/, '')
	const m = s.match(/^(\d{1,2}|VII|VIII|IX)[.\-/ ](\d{1,2})$/)
	if (m === null) return null
	const level = /^\d+$/.test(m[1] as string)
		? Number(m[1])
		: LEVEL_BY_ROMAN[m[1] as string]
	if (level === undefined || level < 1 || level > 12) return null
	const roman = ROMAN_BY_LEVEL[level]
	return {
		gradeLevel: level,
		name:
			roman !== undefined
				? `${roman}-${Number(m[2])}`
				: `${level}-${Number(m[2])}`,
	}
}

/**
 * Peran pusat -> peran lokal; null = tidak disinkronkan (ortu dll).
 * kepala_sekolah/pengawas memetakan ke guru (0.9.6, keputusan Pak
 * Gun 23 Des 2026: pengawas boleh masuk sebagai guru), sama dengan
 * pemetaan login SSO di auth/gezylogin.ts — jangan sampai yang
 * bisa login tidak tersinkron, atau sebaliknya.
 */
export function centralRoleToLocal(
	roles: readonly string[],
): CentralRole | null {
	if (roles.includes('admin') || roles.includes('superadmin')) return 'admin'
	if (
		roles.includes('guru') ||
		roles.includes('kepala_sekolah') ||
		roles.includes('pengawas')
	) {
		return 'guru'
	}
	if (roles.includes('murid')) return 'murid'
	return null
}

/** Bentuk NIS yang dianggap sama: persis dan tanpa nol depan. */
export function nisMatchKeys(nis: string | null | undefined): string[] {
	const v = String(nis ?? '').trim()
	if (v === '') return []
	const keys = new Set<string>([v])
	if (/^\d+$/.test(v)) {
		const stripped = v.replace(/^0+/, '')
		if (stripped !== '') keys.add(stripped)
	}
	return [...keys]
}

/** Nama term lokal dari periode pusat: "Ganjil-2026/2027". */
export function termNameForPeriod(period: {
	academicYear: string
	semester: string
}): string | null {
	if (!/^\d{4}\/\d{4}$/.test(period.academicYear)) return null
	if (period.semester !== 'Ganjil' && period.semester !== 'Genap') return null
	return `${period.semester}-${period.academicYear}`
}

/** Tanggal term: dari pusat bila ada, else konvensi Jul-Jun. */
export function termDatesForPeriod(period: DirectoryPeriod): {
	startsOn: string
	endsOn: string
	yearStartsOn: string
	yearEndsOn: string
} {
	const firstYear = Number(period.academicYear.slice(0, 4))
	const yearStartsOn = `${firstYear}-07-01`
	const yearEndsOn = `${firstYear + 1}-06-30`
	const fallback =
		period.semester === 'Ganjil'
			? { startsOn: yearStartsOn, endsOn: `${firstYear}-12-31` }
			: { startsOn: `${firstYear + 1}-01-01`, endsOn: yearEndsOn }
	return {
		startsOn: period.startsOn ?? fallback.startsOn,
		endsOn: period.endsOn ?? fallback.endsOn,
		yearStartsOn,
		yearEndsOn,
	}
}

/**
 * Nomor phone sesudah sync: nilai pusat apa adanya (termasuk null =
 * dikosongkan di pusat) BILA field-nya ada; field tidak ada sama
 * sekali (GezyLogin lama) -> nomor lokal dipertahankan.
 */
export function phoneFromCentre(
	profile: DirectoryProfile,
	phoneLokal: string | null | undefined,
): string | null {
	if (!Object.hasOwn(profile, 'phone')) return phoneLokal ?? null
	const v = String(profile.phone ?? '')
		.trim()
		.slice(0, 32)
	return v === '' ? null : v
}

// ---------------------------------------------------------------------------
// Laporan
// ---------------------------------------------------------------------------

export interface EntityCounts {
	dibuat: number
	diperbarui: number
	dilewati: number
	gagal: number
}
export type SyncCounts = Record<string, EntityCounts>
export interface SyncErrorEntry {
	entitas: string
	kunci: string
	pesan: string
}
export interface SyncReport {
	mode: 'simulasi' | 'terapkan'
	status: 'selesai' | 'gagal'
	counts: SyncCounts
	errors: SyncErrorEntry[]
	catatan: string[]
	runId: number | null
}

export const SYNC_GROUPS = [
	'periode',
	'kelas',
	'guru',
	'murid',
	'enrolmen',
] as const

function emptyCounts(): SyncCounts {
	const c: SyncCounts = {}
	for (const g of SYNC_GROUPS) {
		c[g] = { dibuat: 0, diperbarui: 0, dilewati: 0, gagal: 0 }
	}
	return c
}

function bump(counts: SyncCounts, entitas: string, field: keyof EntityCounts) {
	const group = counts[entitas] ?? {
		dibuat: 0,
		diperbarui: 0,
		dilewati: 0,
		gagal: 0,
	}
	group[field] += 1
	counts[entitas] = group
}

// ---------------------------------------------------------------------------
// Snapshot lokal + data pusat + aksi rencana
// ---------------------------------------------------------------------------

export interface LocalUser {
	id: number
	idpSubject: string
	centralUserId: number | null
	fullName: string
	username: string | null
	email: string | null
	phone: string | null
	school: string | null
	role: Role
	centralRole: CentralRole | null
	roleOverride: boolean
	roleOverrideRole: Role | null
	status: 'active' | 'deactivated'
}

export interface LocalYear {
	id: number
	name: string
	startsOn: string
	endsOn: string
}

export interface LocalTerm {
	id: number
	academicYearId: number
	centralId: number | null
	name: string
	startsOn: string
	endsOn: string
}

export interface LocalClass {
	id: number
	termId: number
	centralId: number | null
	name: string
	gradeLevel: number
	homeroomTeacherId: number | null
}

export interface LocalEnrollment {
	id: number
	studentId: number
	classId: number
	termId: number
	centralId: number | null
	status: 'active' | 'moved'
}

export interface LocalSnapshot {
	users: LocalUser[]
	years: LocalYear[]
	terms: LocalTerm[]
	classes: LocalClass[]
	enrollments: LocalEnrollment[]
}

export interface CentralData {
	period: DirectoryPeriod
	classes: DirectoryClass[]
	/** Profil staf (guru/wali/admin) menurut sub. */
	staffProfiles: Map<string, DirectoryProfile>
	/** Enrolmen aktif terpilih per murid pusat (student_user_id). */
	enrollmentByStudent: Map<number, DirectoryEnrollment>
	closedEnrollments: DirectoryEnrollment[]
	studentProfiles: Map<string, DirectoryProfile>
	/** Galat pengambilan profil/daftar; ikut laporan sebagai Baris Gagal. */
	fetchErrors: SyncErrorEntry[]
	ortuCount: number
}

export type SyncAction =
	| {
			kind: 'insert-year'
			id: number
			name: string
			startsOn: string
			endsOn: string
	  }
	| {
			kind: 'insert-term'
			id: number
			academicYearId: number
			centralId: number
			name: string
			startsOn: string
			endsOn: string
	  }
	| {
			kind: 'update-term'
			id: number
			centralId: number
			startsOn: string
			endsOn: string
	  }
	| { kind: 'insert-user'; id: number; user: Omit<LocalUser, 'id'> }
	| { kind: 'update-user'; id: number; user: Omit<LocalUser, 'id'> }
	| { kind: 'deactivate-user'; id: number }
	| { kind: 'revoke-sessions'; id: number }
	| {
			kind: 'insert-class'
			id: number
			termId: number
			centralId: number
			name: string
			gradeLevel: number
			homeroomTeacherId: number | null
	  }
	| {
			kind: 'update-class'
			id: number
			centralId: number
			name: string
			gradeLevel: number
			homeroomTeacherId: number | null
	  }
	| {
			kind: 'insert-enrollment'
			id: number
			studentId: number
			classId: number
			termId: number
			centralId: number
	  }
	| {
			kind: 'update-enrollment'
			id: number
			classId: number
			centralId: number
			status: 'active' | 'moved'
	  }

export interface SyncPlan {
	counts: SyncCounts
	errors: SyncErrorEntry[]
	catatan: string[]
	actions: SyncAction[]
	/** Id term aktif hasil rencana (negatif = baris baru virtual). */
	termId: number
}

// ---------------------------------------------------------------------------
// Perencana murni
// ---------------------------------------------------------------------------

interface PlanCtx {
	counts: SyncCounts
	errors: SyncErrorEntry[]
	catatan: string[]
	actions: SyncAction[]
	users: LocalUser[]
	classes: LocalClass[]
	enrollments: LocalEnrollment[]
	matchedUserIds: Set<number>
	matchedClassIds: Set<number>
	virtualId: number
}

function identityValue(profile: DirectoryProfile, type: string): string | null {
	const v = profile.identities.find((i) => i.type === type)?.value
	const trimmed = v === undefined ? '' : v.trim()
	return trimmed === '' ? null : trimmed
}

/**
 * Pesan Baris Gagal bentrok tautan (0.9.3, pola GezyDafnil
 * 1.1.4): sebutkan baris lokal persisnya (username lokal, nama
 * lokal, akun pusat pemegang tautan) dan jalur pencocokannya,
 * supaya admin tahu baris mana yang dilepas tautannya di
 * halaman Anggota. Pesan lama tidak menyebut baris lokal mana
 * pun sehingga bentroknya tidak bisa dibetulkan.
 */
export function pesanBentrokTautan(
	profile: { name: string; username: string },
	row: {
		fullName: string
		username: string | null
		role: string
		centralUserId: number | null
		idpSubject?: string
	},
	jalur: string,
): string {
	const usernameLokal = row.username ?? '(tanpa username)'
	const akunPusat =
		row.centralUserId !== null
			? `akun pusat #${row.centralUserId}`
			: `sub pusat ${row.idpSubject ?? '—'}`
	return (
		`Pengguna pusat ${profile.name} (username ${profile.username}) bentrok dengan ` +
		`baris lokal username "${usernameLokal}" (${row.fullName}, peran ${row.role}) yang sudah tertaut ke akun ` +
		`GezyLogin lain (${akunPusat}), cocok lewat ${jalur}. ` +
		`Tidak diubah — lepas tautan baris lokal "${usernameLokal}" di Anggota ` +
		`(tombol Lepas tautan), lalu sinkronkan lagi.`
	)
}

/** Jalur pencocokan username/NIS pusat ke baris lokal, untuk pesan bentrok. */
function jalurCocokUsername(profile: DirectoryProfile, row: LocalUser): string {
	if (row.username !== null && row.username === profile.username) {
		return `username pusat ${profile.username}`
	}
	const nis = identityValue(profile, 'NIS')
	if (
		nis !== null &&
		row.username !== null &&
		nisMatchKeys(nis).includes(row.username)
	) {
		return `NIS pusat ${nis}`
	}
	return `username/NIS pusat ${profile.username} (varian nol depan)`
}

/**
 * Upsert satu pengguna dari profil pusat ke dalam rencana.
 * Pencocokan: central_user_id -> idp_subject -> username (termasuk
 * varian NIS nol-depan). Cocok hanya lewat username tetapi peran
 * berbeda (dan bukan override petugas) = konflik, tidak diambil
 * alih — terutama admin lokal murni tidak pernah diambil alih.
 */
function planUpsertUser(
	ctx: PlanCtx,
	grup: string,
	profile: DirectoryProfile,
	centralRole: CentralRole,
): LocalUser | null {
	const sub = profile.sub
	const centralId = /^\d+$/.test(sub) ? Number(sub) : null
	const activeCentre = profile.status !== 'nonaktif'
	const statusBaru: LocalUser['status'] = activeCentre
		? 'active'
		: 'deactivated'

	const byCentral =
		centralId === null
			? undefined
			: ctx.users.find((u) => u.centralUserId === centralId)
	const bySubject = ctx.users.find((u) => u.idpSubject === sub)
	let row: LocalUser | null = byCentral ?? bySubject ?? null
	let matchedByUsername = false
	if (row === null) {
		const keys = new Set<string>([
			profile.username,
			...nisMatchKeys(profile.username),
			...nisMatchKeys(identityValue(profile, 'NIS')),
		])
		const candidates = ctx.users.filter(
			(u) =>
				u.centralUserId === null && u.username !== null && keys.has(u.username),
		)
		// Baris lokal cocok username/NIS tetapi sudah tertaut akun
		// pusat lain (0.9.3): Baris Gagal bentrok yang menyebut
		// baris persisnya. Tanpa ini rencana membuat baris baru
		// ber-username sama dan tabrakan unik baru ketahuan saat
		// Terapkan menulis.
		const linkedConflicts = ctx.users.filter(
			(u) =>
				u.centralUserId !== null &&
				u.centralUserId !== centralId &&
				u.username !== null &&
				keys.has(u.username),
		)
		if (candidates.length === 0 && linkedConflicts.length === 1) {
			const bentrok = linkedConflicts[0] as LocalUser
			ctx.errors.push({
				entitas: grup,
				kunci: profile.username,
				pesan: pesanBentrokTautan(
					profile,
					bentrok,
					jalurCocokUsername(profile, bentrok),
				),
			})
			bump(ctx.counts, grup, 'gagal')
			return null
		}
		if (candidates.length + linkedConflicts.length > 1) {
			const semua = [...candidates, ...linkedConflicts]
			ctx.errors.push({
				entitas: grup,
				kunci: profile.username,
				pesan: `Ada ${semua.length} pengguna lokal yang mungkin sama dengan ${profile.name} (${profile.username}): ${semua.map((u) => `"${u.username}" (${u.fullName}, peran ${u.role}, ${u.centralUserId !== null ? `tertaut akun pusat #${u.centralUserId}` : 'belum tertaut pusat'})`).join('; ')}. Tidak ditebak — bersihkan data gandanya (lepas tautan baris yang salah tertaut di Anggota), lalu sinkronkan lagi.`,
			})
			bump(ctx.counts, grup, 'gagal')
			return null
		}
		row = candidates[0] ?? null
		matchedByUsername = row !== null
	}

	if (
		row !== null &&
		matchedByUsername &&
		!row.roleOverride &&
		row.role !== centralRole
	) {
		ctx.errors.push({
			entitas: grup,
			kunci: profile.username,
			pesan: `Pengguna pusat ${profile.name} (username ${profile.username}, peran pusat ${profile.roles.join(', ') || '—'}) cocok lewat ${jalurCocokUsername(profile, row)} dengan baris lokal username "${row.username}" (${row.fullName}) yang berperan ${row.role} dan belum tertaut pusat. Tidak diambil alih — betulkan peran baris lokal "${row.username}" atau peran pusatnya, lalu sinkronkan lagi.`,
		})
		bump(ctx.counts, grup, 'gagal')
		return null
	}
	if (
		row !== null &&
		row.idpSubject !== '' &&
		!row.idpSubject.startsWith('local:') &&
		row.idpSubject !== sub &&
		// Akun pusat yang sama (central_user_id cocok) bukan
		// bentrok: sub-nya diperbarui rencana seperti biasa.
		!(centralId !== null && row.centralUserId === centralId) &&
		(row.centralUserId !== null || matchedByUsername)
	) {
		ctx.errors.push({
			entitas: grup,
			kunci: profile.username,
			pesan: pesanBentrokTautan(
				profile,
				row,
				matchedByUsername
					? jalurCocokUsername(profile, row)
					: `akun pusat #${row.centralUserId}`,
			),
		})
		bump(ctx.counts, grup, 'gagal')
		return null
	}

	const emailPusat = identityValue(profile, 'EMAIL')
	if (row === null) {
		if (!activeCentre) {
			bump(ctx.counts, grup, 'dilewati')
			ctx.catatan.push(
				`Pengguna pusat ${profile.name} (${profile.username}) nonaktif dan belum ada lokal; tidak dibuat.`,
			)
			return null
		}
		const id = ctx.virtualId--
		const user: LocalUser = {
			id,
			idpSubject: sub,
			centralUserId: centralId,
			fullName: profile.name,
			username: profile.username,
			email: emailPusat,
			phone: phoneFromCentre(profile, null),
			school: profile.school,
			role: centralRole,
			centralRole,
			roleOverride: false,
			roleOverrideRole: null,
			status: 'active',
		}
		const { id: _id, ...fields } = user
		ctx.actions.push({ kind: 'insert-user', id, user: fields })
		ctx.users.push(user)
		ctx.matchedUserIds.add(id)
		bump(ctx.counts, grup, 'dibuat')
		return user
	}

	ctx.matchedUserIds.add(row.id)
	const phoneBaru = phoneFromCentre(profile, row.phone)
	const emailBaru = emailPusat ?? row.email
	const schoolBaru = profile.school ?? row.school
	// Peran efektif pusat menang untuk admin titipan app_admin;
	// selain itu pin lokal (flag petugas) dipertahankan (0.8.0).
	let roleBaru: Role = effectiveLocalRole(
		centralRole,
		row.roleOverride,
		row.roleOverrideRole,
		row.role,
	)
	if (
		row.role === 'admin' &&
		roleBaru !== 'admin' &&
		statusBaru === 'active' &&
		!ctx.users.some(
			(u) => u.id !== row.id && u.role === 'admin' && u.status === 'active',
		)
	) {
		roleBaru = 'admin'
		ctx.catatan.push(
			`${profile.name} (${profile.username}) seharusnya turun dari admin mengikuti pusat, tetapi ia admin aktif terakhir di Gezy-Perpus; peran admin dipertahankan sampai ada admin aktif lain.`,
		)
	}
	let usernameBaru = row.username
	if (usernameBaru !== profile.username) {
		const pemilik = ctx.users.find(
			(u) => u.username === profile.username && u.id !== row?.id,
		)
		if (pemilik !== undefined) {
			ctx.errors.push({
				entitas: grup,
				kunci: profile.username,
				pesan: `Username pusat ${profile.username} (${profile.name}) sudah dipakai baris lokal lain username "${pemilik.username}" (${pemilik.fullName}, peran ${pemilik.role}${pemilik.centralUserId !== null ? `, tertaut akun pusat #${pemilik.centralUserId}` : ', belum tertaut pusat'}). Username baris lokal "${row.username}" (${row.fullName}) dipertahankan; betulkan baris "${pemilik.username}" (lepas tautannya di Anggota bila salah tertaut), lalu sinkronkan lagi.`,
			})
			bump(ctx.counts, grup, 'gagal')
		} else {
			usernameBaru = profile.username
		}
	}
	const berubah =
		row.fullName !== profile.name ||
		row.username !== usernameBaru ||
		row.role !== roleBaru ||
		row.centralRole !== centralRole ||
		row.status !== statusBaru ||
		row.centralUserId !== centralId ||
		row.idpSubject !== sub ||
		row.phone !== phoneBaru ||
		row.email !== emailBaru ||
		row.school !== schoolBaru
	if (!berubah) {
		bump(ctx.counts, grup, 'dilewati')
		return row
	}
	const updated: LocalUser = {
		...row,
		idpSubject: sub,
		centralUserId: centralId,
		fullName: profile.name,
		username: usernameBaru,
		email: emailBaru,
		phone: phoneBaru,
		school: schoolBaru,
		role: roleBaru,
		centralRole,
		status: statusBaru,
	}
	const { id: _id, ...fields } = updated
	ctx.actions.push({ kind: 'update-user', id: row.id, user: fields })
	if (row.role === 'admin' && roleBaru !== 'admin') {
		// Turun dari admin: sesi lama dicabut.
		ctx.actions.push({ kind: 'revoke-sessions', id: row.id })
	}
	if (row.status === 'active' && !activeCentre) {
		ctx.actions.push({ kind: 'deactivate-user', id: row.id })
		ctx.catatan.push(
			`${profile.name} (${profile.username}) dinonaktifkan mengikuti status pusat. Riwayat pinjaman tetap tersimpan; sesi login dicabut.`,
		)
	}
	Object.assign(row, updated)
	bump(ctx.counts, grup, 'diperbarui')
	return row
}

/**
 * Rencana sinkronisasi murni. Melempar Error hanya bila periode
 * tidak bisa dipetakan sama sekali; baris bermasalah menjadi
 * Baris Gagal dan baris lain tetap jalan.
 */
export function planSync(
	snapshot: LocalSnapshot,
	central: CentralData,
): SyncPlan {
	const counts = emptyCounts()
	const errors: SyncErrorEntry[] = [...central.fetchErrors]
	const catatan: string[] = []
	const actions: SyncAction[] = []
	const ctx: PlanCtx = {
		counts,
		errors,
		catatan,
		actions,
		users: snapshot.users.map((u) => ({ ...u })),
		classes: snapshot.classes.map((c) => ({ ...c })),
		enrollments: snapshot.enrollments.map((e) => ({ ...e })),
		matchedUserIds: new Set(),
		matchedClassIds: new Set(),
		virtualId: -1,
	}
	const { period } = central
	const termName = termNameForPeriod(period)
	if (termName === null) {
		throw new Error(
			`Periode pusat ${period.semester} ${period.academicYear} tidak bisa dipetakan ke term lokal (nama wajib Ganjil/Genap-YYYY/YYYY). Betulkan periode di GezyLogin.`,
		)
	}
	if (central.ortuCount > 0) {
		catatan.push(
			`${central.ortuCount} orang tua/wali ada di pusat tetapi tidak disinkronkan: Gezy-Perpus tidak punya peran ortu.`,
		)
	}

	// 1) Periode aktif -> academic_years + terms.
	const dates = termDatesForPeriod(period)
	const yearRow = snapshot.years.find((y) => y.name === period.academicYear)
	let yearId: number
	if (yearRow === undefined) {
		yearId = ctx.virtualId--
		actions.push({
			kind: 'insert-year',
			id: yearId,
			name: period.academicYear,
			startsOn: dates.yearStartsOn,
			endsOn: dates.yearEndsOn,
		})
	} else {
		yearId = yearRow.id
	}
	const termRow =
		snapshot.terms.find((t) => t.centralId === period.id) ??
		snapshot.terms.find((t) => t.name === termName) ??
		null
	let termId: number
	if (termRow === null) {
		termId = ctx.virtualId--
		actions.push({
			kind: 'insert-term',
			id: termId,
			academicYearId: yearId,
			centralId: period.id,
			name: termName,
			startsOn: dates.startsOn,
			endsOn: dates.endsOn,
		})
		bump(counts, 'periode', 'dibuat')
	} else {
		termId = termRow.id
		// Tanggal lokal hanya ditimpa bila pusat mengirim tanggal.
		const startsOn = period.startsOn ?? termRow.startsOn
		const endsOn = period.endsOn ?? termRow.endsOn
		if (
			termRow.centralId !== period.id ||
			termRow.startsOn !== startsOn ||
			termRow.endsOn !== endsOn
		) {
			actions.push({
				kind: 'update-term',
				id: termId,
				centralId: period.id,
				startsOn,
				endsOn,
			})
			bump(counts, 'periode', 'diperbarui')
		} else {
			bump(counts, 'periode', 'dilewati')
		}
	}

	// 2) Guru/staf (admin/superadmin -> admin, guru -> guru).
	const staffLocalBySub = new Map<string, LocalUser>()
	for (const [sub, profile] of central.staffProfiles) {
		if (profile.username === sub) {
			errors.push({
				entitas: 'guru',
				kunci: sub,
				pesan:
					'Guru dilewati pada sinkronisasi ini karena profilnya tidak bisa diambil dari Directory.',
			})
			bump(counts, 'guru', 'gagal')
			continue
		}
		const role = centralRoleToLocal(profile.roles)
		if (role === null || role === 'murid') {
			bump(counts, 'guru', 'dilewati')
			catatan.push(
				`Pengguna pusat ${profile.name} (${profile.username}) berperan ${profile.roles.join(', ') || '—'}, tidak disinkronkan sebagai guru/admin.`,
			)
			continue
		}
		const row = planUpsertUser(ctx, 'guru', profile, role)
		// Guru nonaktif pusat (baru dilewati / lama dinonaktifkan)
		// tidak ditunjuk jadi wali kelas: turunan tidak menunjuk
		// pengguna nonaktif, wali lokal dipertahankan + dicatat
		// pada langkah kelas (0.9.4).
		if (row !== null && row.status === 'active') {
			staffLocalBySub.set(sub, row)
		}
	}

	// 3) Kelas (+ wali bila tersinkron).
	const classLocalByCentral = new Map<number, LocalClass>()
	for (const c of central.classes) {
		const parsed = parseCentralClassCode(c.code)
		if (parsed === null) {
			errors.push({
				entitas: 'kelas',
				kunci: c.code,
				pesan: `Kode kelas pusat "${c.code}" (${c.name}) tidak bisa dipetakan ke tingkat+nomor. Betulkan kodenya di GezyLogin.`,
			})
			bump(counts, 'kelas', 'gagal')
			continue
		}
		let row =
			ctx.classes.find((x) => x.centralId === c.id) ??
			ctx.classes.find((x) => x.termId === termId && x.name === parsed.name) ??
			null
		const waliLocal =
			c.wali !== null ? staffLocalBySub.get(c.wali.sub) : undefined
		if (c.wali !== null && waliLocal === undefined) {
			catatan.push(
				`Wali kelas ${c.code} (${c.wali.name}) belum tersinkron sebagai guru aktif (belum ada lokal atau nonaktif di pusat); wali lokal dipertahankan.`,
			)
		}
		if (row === null) {
			const id = ctx.virtualId--
			row = {
				id,
				termId,
				centralId: c.id,
				name: parsed.name,
				gradeLevel: parsed.gradeLevel,
				homeroomTeacherId: waliLocal?.id ?? null,
			}
			actions.push({
				kind: 'insert-class',
				id,
				termId,
				centralId: c.id,
				name: parsed.name,
				gradeLevel: parsed.gradeLevel,
				homeroomTeacherId: waliLocal?.id ?? null,
			})
			ctx.classes.push(row)
			bump(counts, 'kelas', 'dibuat')
		} else {
			const waliBaru = waliLocal?.id ?? row.homeroomTeacherId
			const berubah =
				row.centralId !== c.id ||
				row.name !== parsed.name ||
				row.gradeLevel !== parsed.gradeLevel ||
				row.homeroomTeacherId !== waliBaru
			if (!berubah) {
				bump(counts, 'kelas', 'dilewati')
			} else {
				actions.push({
					kind: 'update-class',
					id: row.id,
					centralId: c.id,
					name: parsed.name,
					gradeLevel: parsed.gradeLevel,
					homeroomTeacherId: waliBaru,
				})
				row.centralId = c.id
				row.name = parsed.name
				row.gradeLevel = parsed.gradeLevel
				row.homeroomTeacherId = waliBaru
				bump(counts, 'kelas', 'diperbarui')
			}
		}
		ctx.matchedClassIds.add(row.id)
		classLocalByCentral.set(c.id, row)
	}

	// 4) Murid + enrolmen aktif.
	let enrolmenTermLamaDitutup = 0
	const activeCentralStudentIds = new Set<number>()
	for (const [sid, enrollment] of central.enrollmentByStudent) {
		const sub = String(sid)
		activeCentralStudentIds.add(sid)
		const profile = central.studentProfiles.get(sub)
		if (profile === undefined || profile.username === sub) {
			errors.push({
				entitas: 'murid',
				kunci: sub,
				pesan:
					'Murid dilewati pada sinkronisasi ini karena profilnya tidak bisa diambil dan tidak ada di daftar siswa kelas.',
			})
			bump(counts, 'murid', 'gagal')
			continue
		}
		const role = centralRoleToLocal(profile.roles)
		if (role !== 'murid') {
			bump(counts, 'murid', 'dilewati')
			catatan.push(
				`Pengguna pusat ${profile.name} (${profile.username}) punya enrolmen aktif tetapi berperan ${profile.roles.join(', ') || '—'}, bukan murid; dilewati.`,
			)
			continue
		}
		const kelasLocal = classLocalByCentral.get(enrollment.classId)
		if (kelasLocal === undefined) {
			errors.push({
				entitas: 'murid',
				kunci: profile.username,
				pesan: `Murid ${profile.name} dilewati: kelas pusatnya (${enrollment.classCode ?? enrollment.classId}) gagal tersinkron.`,
			})
			bump(counts, 'murid', 'gagal')
			continue
		}
		const userRow = planUpsertUser(ctx, 'murid', profile, 'murid')
		if (userRow === null) continue
		if (profile.status === 'nonaktif') {
			// Murid lama nonaktif pusat: baris lokal sudah ditandai
			// deactivated + sesi dicabut di planUpsertUser. Enrolmen
			// pusat yang masih terbuka TIDAK menghidupkan enrolmen
			// lokal jadi active lagi — enrolmen aktif lokal ditutup
			// moved, riwayat pinjaman/kelas tetap tersimpan (0.9.4).
			for (const enrol of ctx.enrollments) {
				if (enrol.studentId === userRow.id && enrol.status === 'active') {
					actions.push({
						kind: 'update-enrollment',
						id: enrol.id,
						classId: enrol.classId,
						centralId: enrol.centralId ?? 0,
						status: 'moved',
					})
					enrol.status = 'moved'
					bump(counts, 'enrolmen', 'diperbarui')
				}
			}
			catatan.push(
				`Enrolmen murid nonaktif ${profile.name} (${profile.username}) tidak dibuat/dihidupkan; enrolmen aktif lokalnya ditutup (moved).`,
			)
			continue
		}
		let enrol =
			ctx.enrollments.find((x) => x.centralId === enrollment.id) ??
			ctx.enrollments.find(
				(x) => x.studentId === userRow.id && x.termId === termId,
			) ??
			null
		if (enrol === null) {
			const id = ctx.virtualId--
			enrol = {
				id,
				studentId: userRow.id,
				classId: kelasLocal.id,
				termId,
				centralId: enrollment.id,
				status: 'active',
			}
			actions.push({
				kind: 'insert-enrollment',
				id,
				studentId: userRow.id,
				classId: kelasLocal.id,
				termId,
				centralId: enrollment.id,
			})
			ctx.enrollments.push(enrol)
			bump(counts, 'enrolmen', 'dibuat')
		} else if (
			enrol.status !== 'active' ||
			enrol.centralId !== enrollment.id ||
			enrol.classId !== kelasLocal.id
		) {
			actions.push({
				kind: 'update-enrollment',
				id: enrol.id,
				classId: kelasLocal.id,
				centralId: enrollment.id,
				status: 'active',
			})
			enrol.classId = kelasLocal.id
			enrol.centralId = enrollment.id
			enrol.status = 'active'
			bump(counts, 'enrolmen', 'diperbarui')
		} else {
			bump(counts, 'enrolmen', 'dilewati')
		}
		// Enrolmen aktif term aktif sudah pasti ada: tutup enrolmen
		// aktif term LAIN murid ini jadi moved (0.9.0). Tanpa ini
		// murid lanjut punya 2-3 enrolmen aktif dan join kelas
		// menggandakan pinjaman/anggota/laporan. Baris lama tidak
		// dihapus — riwayat kelas semester lalu tetap tersimpan.
		for (const lama of ctx.enrollments) {
			if (
				lama.studentId === userRow.id &&
				lama.termId !== termId &&
				lama.status === 'active'
			) {
				actions.push({
					kind: 'update-enrollment',
					id: lama.id,
					classId: lama.classId,
					centralId: lama.centralId ?? 0,
					status: 'moved',
				})
				lama.status = 'moved'
				enrolmenTermLamaDitutup++
				bump(counts, 'enrolmen', 'diperbarui')
			}
		}
	}
	if (enrolmenTermLamaDitutup > 0) {
		catatan.push(
			`${enrolmenTermLamaDitutup} enrolmen aktif term lama ditutup (moved) karena muridnya sudah punya enrolmen term aktif; riwayat kelas lama tetap tersimpan.`,
		)
	}
	for (const e of central.closedEnrollments) {
		if (!activeCentralStudentIds.has(e.studentUserId)) {
			bump(counts, 'murid', 'dilewati')
			catatan.push(
				`Murid pusat ${e.studentName ?? e.studentUserId} enrolmennya sudah tertutup pada periode aktif; tidak dibuatkan baris baru.`,
			)
		}
	}

	// 5) Hilang dari pusat: murid/guru/petugas tertaut pusat yang
	// tidak terlihat lagi dinonaktifkan, tidak dihapus. Admin
	// tertaut dicatat saja; admin lokal murni tidak disentuh.
	const staffCentralIds = new Set<number>()
	for (const sub of central.staffProfiles.keys()) {
		if (/^\d+$/.test(sub)) staffCentralIds.add(Number(sub))
	}
	for (const user of ctx.users) {
		if (user.centralUserId === null || user.status !== 'active') continue
		if (ctx.matchedUserIds.has(user.id)) continue
		const hilangMurid =
			user.role === 'murid' && !activeCentralStudentIds.has(user.centralUserId)
		const hilangGuru =
			(user.role === 'guru' || user.role === 'petugas') &&
			!staffCentralIds.has(user.centralUserId)
		if (!hilangMurid && !hilangGuru) continue
		actions.push({ kind: 'deactivate-user', id: user.id })
		user.status = 'deactivated'
		ctx.matchedUserIds.add(user.id)
		for (const enrol of ctx.enrollments) {
			if (enrol.studentId === user.id && enrol.status === 'active') {
				actions.push({
					kind: 'update-enrollment',
					id: enrol.id,
					classId: enrol.classId,
					centralId: enrol.centralId ?? 0,
					status: 'moved',
				})
				enrol.status = 'moved'
				bump(counts, 'enrolmen', 'diperbarui')
			}
		}
		bump(counts, hilangMurid ? 'murid' : 'guru', 'diperbarui')
		catatan.push(
			`${hilangMurid ? 'Murid' : 'Guru'} ${user.fullName} (${user.username ?? user.centralUserId}) dinonaktifkan karena ${hilangMurid ? 'tidak lagi punya enrolmen aktif' : 'tidak lagi ada di daftar guru/wali'} di pusat. Riwayat pinjaman tetap tersimpan.`,
		)
	}

	// 6) Catatan lokal-saja: tidak disentuh sinkronisasi.
	const lokalSaja = (label: string, names: string[]) => {
		if (names.length === 0) return
		const contoh = names.slice(0, 10).join(', ')
		catatan.push(
			`${label} lokal saja (${names.length}), tidak diubah sinkronisasi: ${contoh}${names.length > 10 ? ', …' : ''}.`,
		)
	}
	lokalSaja(
		'Pengguna',
		ctx.users
			.filter((u) => u.id > 0 && !ctx.matchedUserIds.has(u.id))
			.map(
				(u) =>
					`${u.fullName} (${u.username ?? (u.idpSubject || u.id)} · ${u.role})`,
			),
	)
	lokalSaja(
		'Kelas',
		ctx.classes
			.filter((c) => c.id > 0 && !ctx.matchedClassIds.has(c.id))
			.map((c) => c.name),
	)

	return { counts, errors, catatan, actions, termId }
}

// ---------------------------------------------------------------------------
// Pengambilan data pusat
// ---------------------------------------------------------------------------

async function fetchProfiles(
	client: DirectoryClient,
	token: string,
	subs: string[],
	grup: string,
	errors: SyncErrorEntry[],
	fallback: Map<string, DirectoryProfile>,
): Promise<Map<string, DirectoryProfile>> {
	const hasil = new Map<string, DirectoryProfile>()
	const rows = await mapPool(subs, 10, async (sub) => {
		try {
			const fetched = await client.fetchProfile(token, sub)
			if (fetched === null) throw new Error('profil kosong')
			// Profil /users/:sub GezyLogin lama belum memuat penanda
			// foto; penanda daftar dipakai (kontrak 1.51.0 memuatnya
			// di semua baris, jadi ini hanya jembatan).
			const fb = fallback.get(sub)
			const profile: DirectoryProfile =
				fetched.hasPhoto === undefined && fb?.hasPhoto !== undefined
					? {
							...fetched,
							hasPhoto: fb.hasPhoto,
							photoUpdatedAt: fb.photoUpdatedAt ?? null,
							picture: fb.picture ?? null,
							pictureUpdatedAt: fb.pictureUpdatedAt ?? null,
						}
					: fetched
			return { sub, profile }
		} catch (e) {
			errors.push({
				entitas: grup,
				kunci: fallback.get(sub)?.username ?? sub,
				pesan: `Profil ${fallback.get(sub)?.name ?? sub} tidak bisa diambil dari Directory (${e instanceof Error ? e.message : 'gagal'}). Data daftar dipakai apa adanya; status/peran mungkin belum mutakhir.`,
			})
			return { sub, profile: fallback.get(sub) ?? null }
		}
	})
	for (const r of rows) {
		if (r.profile !== null) hasil.set(r.sub, r.profile)
	}
	return hasil
}

function fallbackProfile(
	sub: string,
	name: string,
	username: string,
	role: string,
	extra: {
		phone?: string | null
		identities?: { type: string; value: string }[]
		hasPhoto?: boolean
		photoUpdatedAt?: string | null
		picture?: string | null
		pictureUpdatedAt?: string | null
	} = {},
): DirectoryProfile {
	return {
		sub,
		name,
		username,
		roles: [role],
		status: null,
		school: null,
		identities: extra.identities ?? [],
		parents: [],
		...('phone' in extra ? { phone: extra.phone ?? null } : {}),
		...('hasPhoto' in extra
			? {
					hasPhoto: extra.hasPhoto,
					photoUpdatedAt: extra.photoUpdatedAt ?? null,
					picture: extra.picture ?? null,
					pictureUpdatedAt: extra.pictureUpdatedAt ?? null,
				}
			: {}),
	}
}

/** Penanda foto dari baris daftar, untuk fallbackProfile. */
function photoExtra(ref: {
	hasPhoto?: boolean
	photoUpdatedAt?: string | null
	picture?: string | null
	pictureUpdatedAt?: string | null
}): {
	hasPhoto?: boolean
	photoUpdatedAt?: string | null
	picture?: string | null
	pictureUpdatedAt?: string | null
} {
	if (ref.hasPhoto === undefined) return {}
	return {
		hasPhoto: ref.hasPhoto,
		photoUpdatedAt: ref.photoUpdatedAt ?? null,
		picture: ref.picture ?? null,
		pictureUpdatedAt: ref.pictureUpdatedAt ?? null,
	}
}

/** Tarik seluruh data pusat cakupan perpustakaan. */
export async function fetchCentralData(
	client: DirectoryClient,
	token: string,
): Promise<CentralData> {
	const errors: SyncErrorEntry[] = []
	const period = await client.fetchActivePeriod(token)
	if (period === null) {
		throw new Error(
			'Tidak ada periode aktif di GezyLogin — isi dulu Data Master di Panel Admin GezyLogin.',
		)
	}
	const [classes, teachers, enrollments] = await Promise.all([
		client.fetchClasses(token, period.id),
		client.fetchTeachers(token, period.id),
		client.fetchEnrollments(token, period.id),
	])

	// Staf: daftar guru + wali kelas.
	const staffFallback = new Map<string, DirectoryProfile>()
	for (const t of teachers) {
		if (!staffFallback.has(t.sub)) {
			staffFallback.set(
				t.sub,
				fallbackProfile(t.sub, t.name, t.username, 'guru', {
					identities: t.nip ? [{ type: 'NIP', value: t.nip }] : [],
					...('phone' in t ? { phone: t.phone ?? null } : {}),
					...photoExtra(t),
				}),
			)
		}
	}
	for (const c of classes) {
		if (c.wali !== null && !staffFallback.has(c.wali.sub)) {
			staffFallback.set(
				c.wali.sub,
				fallbackProfile(c.wali.sub, c.wali.name, c.wali.username, 'guru', {
					...('phone' in c.wali ? { phone: c.wali.phone ?? null } : {}),
					...photoExtra(c.wali),
				}),
			)
		}
	}
	// App_admin berlingkup Gezy-Perpus yang tidak mengajar tidak ada
	// di daftar guru/wali; /staff memasukkannya dengan peran
	// efektif admin (0.8.0). Pengawas/kepala sekolah murni juga
	// tidak mengajar dan tidak jadi wali, tetapi sejak 0.9.6 mereka
	// anggota setara guru, jadi ikut ditarik dari /staff supaya
	// tersinkron sebelum login pertamanya. Staf lain (tu/staff)
	// tidak ditarik. Gagal mengambil /staff tidak menggagalkan
	// sinkronisasi.
	try {
		for (const profile of await client.fetchStaff(token)) {
			if (staffFallback.has(profile.sub)) continue
			if (
				profile.roles.includes('admin') ||
				profile.roles.includes('app_admin') ||
				profile.roles.includes('kepala_sekolah') ||
				profile.roles.includes('pengawas')
			) {
				staffFallback.set(profile.sub, profile)
			}
		}
	} catch (e) {
		errors.push({
			entitas: 'guru',
			kunci: 'staff',
			pesan: `Daftar staf pusat tidak bisa diambil (${e instanceof Error ? e.message : 'gagal'}); app_admin non-mengajar mungkin belum tersinkron pada putaran ini.`,
		})
	}
	const staffProfiles = await fetchProfiles(
		client,
		token,
		[...staffFallback.keys()],
		'guru',
		errors,
		staffFallback,
	)

	// Murid: enrolmen aktif menentukan siapa + kelasnya.
	const activeEnrollments = enrollments.filter((e) => e.leftAt === null)
	const closedEnrollments = enrollments.filter((e) => e.leftAt !== null)
	const enrollmentByStudent = new Map<number, DirectoryEnrollment>()
	for (const e of activeEnrollments) {
		if (enrollmentByStudent.has(e.studentUserId)) {
			errors.push({
				entitas: 'murid',
				kunci: String(e.studentUserId),
				pesan: `Murid pusat ${e.studentName ?? e.studentUserId} punya lebih dari satu enrolmen aktif pada periode ini; yang pertama dipakai. Betulkan enrolmennya di GezyLogin.`,
			})
			continue
		}
		enrollmentByStudent.set(e.studentUserId, e)
	}
	const classStudentLists = await mapPool(classes, 8, async (c) => {
		try {
			return await client.fetchClassStudents(token, c.id)
		} catch (e) {
			errors.push({
				entitas: 'murid',
				kunci: c.code,
				pesan: `Daftar siswa kelas ${c.name} tidak bisa diambil dari Directory (${e instanceof Error ? e.message : 'gagal'}). Profil enrolmen tetap dipakai.`,
			})
			return []
		}
	})
	const studentFallback = new Map<string, DirectoryProfile>()
	for (const rows of classStudentLists) {
		for (const s of rows) {
			if (!studentFallback.has(s.sub)) {
				studentFallback.set(
					s.sub,
					fallbackProfile(s.sub, s.name, s.username, 'murid', {
						identities: s.nis ? [{ type: 'NIS', value: s.nis }] : [],
						...('phone' in s ? { phone: s.phone ?? null } : {}),
						...photoExtra(s),
					}),
				)
			}
		}
	}
	for (const e of activeEnrollments) {
		const sub = String(e.studentUserId)
		if (!studentFallback.has(sub)) {
			studentFallback.set(
				sub,
				fallbackProfile(sub, e.studentName ?? sub, sub, 'murid', {
					...('phone' in e ? { phone: e.phone ?? null } : {}),
				}),
			)
		}
	}
	const studentProfiles = await fetchProfiles(
		client,
		token,
		[...enrollmentByStudent.keys()].map(String),
		'murid',
		errors,
		studentFallback,
	)
	const ortuSubs = new Set<string>()
	for (const p of studentProfiles.values()) {
		for (const parent of p.parents) ortuSubs.add(parent.sub)
	}

	return {
		period,
		classes,
		staffProfiles,
		enrollmentByStudent,
		closedEnrollments,
		studentProfiles,
		fetchErrors: errors,
		ortuCount: ortuSubs.size,
	}
}

// ---------------------------------------------------------------------------
// Snapshot + penerapan aksi ke MariaDB
// ---------------------------------------------------------------------------

type Row = Record<string, unknown> & RowDataPacket

function num(value: unknown): number | null {
	return typeof value === 'number' ? value : null
}
function str(value: unknown): string | null {
	return typeof value === 'string' ? value : null
}
function dateOnly(value: unknown): string {
	if (value instanceof Date) return value.toISOString().slice(0, 10)
	return String(value ?? '').slice(0, 10)
}

export async function loadSnapshot(pool: DbPool): Promise<LocalSnapshot> {
	const [users] = await pool.query<Row[]>('SELECT * FROM users')
	const [years] = await pool.query<Row[]>('SELECT * FROM academic_years')
	const [terms] = await pool.query<Row[]>('SELECT * FROM terms')
	const [classes] = await pool.query<Row[]>('SELECT * FROM classes')
	const [enrollments] = await pool.query<Row[]>('SELECT * FROM enrollments')
	return {
		users: users.map((u) => ({
			id: u.id as number,
			idpSubject:
				u.idp_subject === null || u.idp_subject === undefined
					? ''
					: String(u.idp_subject),
			centralUserId: num(u.central_user_id),
			fullName: String(u.full_name),
			username: str(u.username),
			email: str(u.email),
			phone: str(u.phone),
			school: str(u.school),
			role: u.role as Role,
			centralRole: (str(u.central_role) as CentralRole | null) ?? null,
			roleOverride: Number(u.role_override) === 1,
			roleOverrideRole: (str(u.role_override_role) as Role | null) ?? null,
			status: u.status as LocalUser['status'],
		})),
		years: years.map((y) => ({
			id: y.id as number,
			name: String(y.name),
			startsOn: dateOnly(y.starts_on),
			endsOn: dateOnly(y.ends_on),
		})),
		terms: terms.map((t) => ({
			id: t.id as number,
			academicYearId: t.academic_year_id as number,
			centralId: num(t.central_id),
			name: String(t.name),
			startsOn: dateOnly(t.starts_on),
			endsOn: dateOnly(t.ends_on),
		})),
		classes: classes.map((c) => ({
			id: c.id as number,
			termId: c.term_id as number,
			centralId: num(c.central_id),
			name: String(c.name),
			gradeLevel: Number(c.grade_level),
			homeroomTeacherId: num(c.homeroom_teacher_id),
		})),
		enrollments: enrollments.map((e) => ({
			id: e.id as number,
			studentId: e.student_id as number,
			classId: e.class_id as number,
			termId: e.term_id as number,
			centralId: num(e.central_id),
			status: e.status as LocalEnrollment['status'],
		})),
	}
}

/**
 * Jalankan aksi rencana baris-per-baris (bukan satu transaksi besar:
 * menarik profil ratusan murid lama, dan sinkronisasi ulang
 * melengkapi yang tertinggal bila aplikasi restart di tengah).
 * Id virtual negatif dipetakan ke id asli hasil insert.
 * Mengembalikan jumlah aksi yang benar-benar ditulis.
 */
export async function applyActions(
	pool: DbPool,
	actions: readonly SyncAction[],
): Promise<number> {
	const idMap = new Map<number, number>()
	const resolve = (id: number): number => (id < 0 ? (idMap.get(id) ?? id) : id)
	let written = 0
	for (const action of actions) {
		switch (action.kind) {
			case 'insert-year': {
				const [r] = await pool.query<ResultSetHeader>(
					'INSERT INTO academic_years (name, starts_on, ends_on) VALUES (?, ?, ?)',
					[action.name, action.startsOn, action.endsOn],
				)
				idMap.set(action.id, r.insertId)
				break
			}
			case 'insert-term': {
				const [r] = await pool.query<ResultSetHeader>(
					'INSERT INTO terms (academic_year_id, central_id, name, starts_on, ends_on) VALUES (?, ?, ?, ?, ?)',
					[
						resolve(action.academicYearId),
						action.centralId,
						action.name,
						action.startsOn,
						action.endsOn,
					],
				)
				idMap.set(action.id, r.insertId)
				break
			}
			case 'update-term':
				await pool.query(
					'UPDATE terms SET central_id = ?, starts_on = ?, ends_on = ? WHERE id = ?',
					[action.centralId, action.startsOn, action.endsOn, action.id],
				)
				break
			case 'insert-user': {
				const u = action.user
				const [r] = await pool.query<ResultSetHeader>(
					`INSERT INTO users
						(idp_subject, central_user_id, full_name, username, email, phone, school, role, central_role, role_override, role_override_role, status)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					[
						u.idpSubject,
						u.centralUserId,
						u.fullName,
						u.username,
						u.email,
						u.phone,
						u.school,
						u.role,
						u.centralRole,
						u.roleOverride ? 1 : 0,
						u.roleOverrideRole,
						u.status,
					],
				)
				idMap.set(action.id, r.insertId)
				break
			}
			case 'update-user': {
				const u = action.user
				await pool.query(
					`UPDATE users SET idp_subject = ?, central_user_id = ?, full_name = ?,
						username = ?, email = ?, phone = ?, school = ?, role = ?,
						central_role = ?, role_override = ?, role_override_role = ?, status = ?
					 WHERE id = ?`,
					[
						u.idpSubject,
						u.centralUserId,
						u.fullName,
						u.username,
						u.email,
						u.phone,
						u.school,
						u.role,
						u.centralRole,
						u.roleOverride ? 1 : 0,
						u.roleOverrideRole,
						u.status,
						action.id,
					],
				)
				break
			}
			case 'revoke-sessions':
				await pool.query('DELETE FROM sessions WHERE user_id = ?', [
					resolve(action.id),
				])
				break
			case 'deactivate-user':
				await pool.query(
					"UPDATE users SET status = 'deactivated' WHERE id = ?",
					[resolve(action.id)],
				)
				await pool.query('DELETE FROM sessions WHERE user_id = ?', [
					resolve(action.id),
				])
				break
			case 'insert-class': {
				const [r] = await pool.query<ResultSetHeader>(
					'INSERT INTO classes (term_id, central_id, name, grade_level, homeroom_teacher_id) VALUES (?, ?, ?, ?, ?)',
					[
						resolve(action.termId),
						action.centralId,
						action.name,
						action.gradeLevel,
						action.homeroomTeacherId === null
							? null
							: resolve(action.homeroomTeacherId),
					],
				)
				idMap.set(action.id, r.insertId)
				break
			}
			case 'update-class':
				await pool.query(
					'UPDATE classes SET central_id = ?, name = ?, grade_level = ?, homeroom_teacher_id = ? WHERE id = ?',
					[
						action.centralId,
						action.name,
						action.gradeLevel,
						action.homeroomTeacherId === null
							? null
							: resolve(action.homeroomTeacherId),
						action.id,
					],
				)
				break
			case 'insert-enrollment': {
				const [r] = await pool.query<ResultSetHeader>(
					"INSERT INTO enrollments (student_id, class_id, term_id, central_id, status) VALUES (?, ?, ?, ?, 'active')",
					[
						resolve(action.studentId),
						resolve(action.classId),
						resolve(action.termId),
						action.centralId,
					],
				)
				idMap.set(action.id, r.insertId)
				break
			}
			case 'update-enrollment':
				await pool.query(
					'UPDATE enrollments SET class_id = ?, central_id = ?, status = ? WHERE id = ?',
					[
						resolve(action.classId),
						action.centralId === 0 ? null : action.centralId,
						action.status,
						action.id,
					],
				)
				break
		}
		written += 1
	}
	return written
}

// ---------------------------------------------------------------------------
// Runner + riwayat
// ---------------------------------------------------------------------------

export interface RunSyncOpts {
	mode: 'simulasi' | 'terapkan'
	triggeredBy: { id: number } | null
	fetchFn?: FetchFn
	/**
	 * Penyegar nama sekolah pusat memakai token Directory yang sama.
	 * `write` false pada simulasi (cache tidak diubah). Gagal di sini
	 * dicatat di catatan, tidak menggagalkan sinkronisasi.
	 */
	refreshSchoolName?: (
		token: string,
		write: boolean,
	) => Promise<{
		name: string | null
		footerText: string | null
		localMasterManagement: boolean | null
	} | null>
}

const STALE_RUN_MS = 15 * 60 * 1000

export async function failStaleRuns(
	pool: DbPool,
	now = Date.now(),
): Promise<number> {
	const [stale] = await pool.query<Row[]>(
		"SELECT id, started_at FROM sync_runs WHERE status = 'berjalan'",
	)
	let n = 0
	for (const run of stale) {
		if (new Date(run.started_at as string).getTime() < now - STALE_RUN_MS) {
			await pool.query(
				"UPDATE sync_runs SET status = 'gagal', finished_at = NOW(), errors = ? WHERE id = ?",
				[
					JSON.stringify([
						{
							entitas: 'sync',
							kunci: String(run.id),
							pesan:
								'Sinkronisasi macet (tidak selesai dalam 15 menit, kemungkinan aplikasi restart di tengah jalan) dan ditandai gagal. Data yang sudah tertulis sebelum macet tetap ada; jalankan sinkronisasi lagi untuk melengkapinya.',
						},
					]),
					run.id,
				],
			)
			n++
		}
	}
	return n
}

export interface SyncRunView {
	id: number
	mode: string
	status: string
	startedBy: number | null
	counts: SyncCounts | null
	errors: SyncErrorEntry[] | null
	catatan: string[] | null
	startedAt: string
	finishedAt: string | null
}

function parseJsonColumn<T>(value: unknown): T | null {
	if (value === null || value === undefined) return null
	if (typeof value === 'string') {
		try {
			return JSON.parse(value) as T
		} catch {
			return null
		}
	}
	return value as T
}

export async function listSyncRuns(
	pool: DbPool,
	limit = 10,
): Promise<SyncRunView[]> {
	const [rows] = await pool.query<Row[]>(
		'SELECT * FROM sync_runs ORDER BY id DESC LIMIT ?',
		[limit],
	)
	return rows.map((r) => ({
		id: r.id as number,
		mode: String(r.mode),
		status: String(r.status),
		startedBy: num(r.started_by),
		counts: parseJsonColumn<SyncCounts>(r.counts),
		errors: parseJsonColumn<SyncErrorEntry[]>(r.errors),
		catatan: parseJsonColumn<string[]>(r.catatan),
		startedAt: new Date(r.started_at as string).toISOString(),
		finishedAt:
			r.finished_at === null || r.finished_at === undefined
				? null
				: new Date(r.finished_at as string).toISOString(),
	}))
}

/**
 * Fase foto profil (0.10.0, kontrak GezyLogin 1.51.0 §7i):
 * salinan lokal foto pusat untuk guru/murid yang tersinkron.
 * Perbarui hanya bila picture_updated_at berubah; picture null /
 * has_photo=false menghapus salinan asal pusat, foto lokal lama
 * dipertahankan. Simulasi hanya menghitung. Kegagalan unduh jadi
 * Baris Gagal entitas foto — foto lama tetap tampil.
 */
async function syncCentralPhotos(
	pool: DbPool,
	client: DirectoryClient,
	token: string,
	central: CentralData,
	write: boolean,
	errors: SyncErrorEntry[],
	catatan: string[],
): Promise<void> {
	const candidates = [
		...central.staffProfiles.values(),
		...central.studentProfiles.values(),
	].filter((p) => p.hasPhoto !== undefined && p.status !== 'nonaktif')
	if (candidates.length === 0) return
	// Resolusi pengguna lokal sesudah apply berdasarkan sub pusat,
	// supaya foto tidak menempel ke baris konflik username.
	const [rows] = await pool.query<
		(RowDataPacket & { id: number; idp_subject: string })[]
	>(
		`SELECT id, idp_subject FROM users
		 WHERE status = 'active' AND idp_subject IN (${candidates.map(() => '?').join(',')})`,
		candidates.map((c) => c.sub),
	)
	const localBySub = new Map(rows.map((r) => [String(r.idp_subject), r.id]))
	const metas = await getPhotoMetas(pool, [...localBySub.values()])
	let diperbarui = 0
	let sudahSama = 0
	let dihapus = 0
	let dipertahankan = 0
	const unduh: { profile: DirectoryProfile; localId: number }[] = []
	for (const profile of candidates) {
		const localId = localBySub.get(profile.sub) ?? 0
		const local = localId > 0 ? (metas.get(localId) ?? null) : null
		const keputusan = decideCentralPhoto({
			hasPhoto: profile.hasPhoto,
			centralUpdatedAt:
				profile.pictureUpdatedAt ?? profile.photoUpdatedAt ?? null,
			local,
		})
		if (keputusan === 'sudah-sama') sudahSama += 1
		else if (keputusan === 'pertahankan') dipertahankan += 1
		else if (keputusan === 'hapus-salinan-pusat') {
			dihapus += 1
			if (write && localId > 0) await deleteCentralPhotoCopy(pool, localId)
		} else if (write && localId <= 0) {
			errors.push({
				entitas: 'foto',
				kunci: profile.username,
				pesan: `Foto profil ${profile.name} belum bisa disalin karena pengguna lokalnya belum tersinkron. Jalankan sinkronisasi lagi.`,
			})
		} else {
			// Simulasi: pengguna baru yang belum terinsert tetap
			// dihitung akan diunduh.
			unduh.push({ profile, localId })
		}
	}
	if (write && unduh.length > 0) {
		const hasil = await mapPool(unduh, 8, async ({ profile, localId }) => {
			const ambil = await client.fetchUserPhoto(token, profile.sub)
			if (ambil.status === 'tidak-ada') {
				// 404 = belum berfoto (kontrak §7i).
				await deleteCentralPhotoCopy(pool, localId)
				return { profile, ok: true, dihapus404: true }
			}
			if (ambil.status !== 'ok')
				return { profile, ok: false, dihapus404: false }
			try {
				await storeCentralPhoto(pool, localId, ambil.bytes, {
					centralUpdatedAt:
						profile.pictureUpdatedAt ?? profile.photoUpdatedAt ?? null,
					pictureRef: profile.picture ?? null,
				})
				return { profile, ok: true, dihapus404: false }
			} catch {
				return { profile, ok: false, dihapus404: false }
			}
		})
		for (const h of hasil) {
			if (h.dihapus404) dihapus += 1
			else if (h.ok) diperbarui += 1
			else {
				errors.push({
					entitas: 'foto',
					kunci: h.profile.username,
					pesan: `Foto profil ${h.profile.name} tidak bisa disalin dari GezyLogin pada putaran ini; foto/inisial lama tetap tampil. Jalankan sinkronisasi lagi.`,
				})
			}
		}
	} else {
		diperbarui = unduh.length
	}
	catatan.push(
		write
			? `Foto profil pusat: ${diperbarui} salinan diperbarui, ${sudahSama} sudah sama, ${dihapus} salinan pusat dihapus, ${dipertahankan} foto lokal dipertahankan (belum ada foto di pusat).`
			: `Foto profil pusat (simulasi): ${diperbarui} salinan akan diperbarui, ${sudahSama} sudah sama, ${dihapus} salinan pusat akan dihapus, ${dipertahankan} foto lokal dipertahankan (belum ada foto di pusat).`,
	)
}

let backgroundPromise: Promise<SyncReport> | null = null

/** Untuk tes: tunggu sync latar belakang selesai. */
export async function whenSyncDone(): Promise<SyncReport | null> {
	return backgroundPromise === null ? null : backgroundPromise.catch(() => null)
}

/** Mulai sync di latar belakang; langsung kembali dengan runId. */
export async function startSync(
	pool: DbPool,
	config: GezyLoginConfig,
	opts: RunSyncOpts,
): Promise<{ started: boolean; runId: number | null }> {
	await failStaleRuns(pool)
	const [running] = await pool.query<Row[]>(
		"SELECT id FROM sync_runs WHERE status = 'berjalan' ORDER BY id DESC LIMIT 1",
	)
	if (running[0] !== undefined || backgroundPromise !== null) {
		return { started: false, runId: num(running[0]?.id) }
	}
	const [result] = await pool.query<ResultSetHeader>(
		"INSERT INTO sync_runs (mode, status, started_by) VALUES (?, 'berjalan', ?)",
		[opts.mode, opts.triggeredBy?.id ?? null],
	)
	const runId = result.insertId
	const promise = executeSync(pool, config, opts, runId)
	backgroundPromise = promise
	promise
		.catch(async (e: unknown) => {
			try {
				await pool.query(
					"UPDATE sync_runs SET status = 'gagal', finished_at = NOW(), errors = ? WHERE id = ?",
					[
						JSON.stringify([
							{
								entitas: 'sync',
								kunci: String(runId),
								pesan: `Sinkronisasi latar belakang gagal: ${e instanceof Error ? e.message : 'kesalahan tidak dikenal'}.`,
							},
						]),
						runId,
					],
				)
			} catch {
				// Run macet akan ditandai failStaleRuns.
			}
		})
		.finally(() => {
			if (backgroundPromise === promise) backgroundPromise = null
		})
	return { started: true, runId }
}

/** Jalankan sync dan tunggu selesai (simulasi + tes). */
export async function runSync(
	pool: DbPool,
	config: GezyLoginConfig,
	opts: RunSyncOpts,
): Promise<SyncReport> {
	const [result] = await pool.query<ResultSetHeader>(
		"INSERT INTO sync_runs (mode, status, started_by) VALUES (?, 'berjalan', ?)",
		[opts.mode, opts.triggeredBy?.id ?? null],
	)
	return executeSync(pool, config, opts, result.insertId)
}

async function executeSync(
	pool: DbPool,
	config: GezyLoginConfig,
	opts: RunSyncOpts,
	runId: number,
): Promise<SyncReport> {
	const write = opts.mode === 'terapkan'
	let counts = emptyCounts()
	let errors: SyncErrorEntry[] = []
	const catatan: string[] = []
	const finish = async (status: 'selesai' | 'gagal'): Promise<SyncReport> => {
		await pool.query(
			'UPDATE sync_runs SET status = ?, counts = ?, errors = ?, catatan = ?, finished_at = NOW() WHERE id = ?',
			[
				status,
				JSON.stringify(counts),
				JSON.stringify(errors.slice(0, 500)),
				JSON.stringify(catatan),
				runId,
			],
		)
		return { mode: opts.mode, status, counts, errors, catatan, runId }
	}

	try {
		const client = new DirectoryClient(config, opts.fetchFn)
		const token = await client.requestToken()
		if (opts.refreshSchoolName !== undefined) {
			const school = await opts
				.refreshSchoolName(token, write)
				.catch(() => null)
			if (school === null) {
				catatan.push(
					'Nama sekolah pusat tidak bisa diambil pada sinkronisasi ini; nama/footer tersimpan/bawaan tetap ditampilkan.',
				)
			} else {
				if (school.name !== null) {
					catatan.push(
						write
							? `Nama sekolah pusat diperbarui: ${school.name}.`
							: `Nama sekolah pusat: ${school.name} (simulasi, cache nama sekolah tidak diubah).`,
					)
				}
				if (school.footerText !== null) {
					catatan.push(
						write
							? `Teks footer pusat diperbarui: ${school.footerText}`
							: `Teks footer pusat: ${school.footerText} (simulasi, cache tidak diubah).`,
					)
				}
				if (school.localMasterManagement !== null) {
					catatan.push(
						`Kelola pengguna & kelas lokal: ${school.localMasterManagement ? 'Aktif' : 'Baca-saja (data master dikelola di GezyLogin; flag petugas tetap lokal)'}${write ? '' : ' (simulasi, cache tidak diubah)'}.`,
					)
				}
			}
		}
		const central = await fetchCentralData(client, token)
		const snapshot = await loadSnapshot(pool)
		const plan = planSync(snapshot, central)
		counts = plan.counts
		errors = plan.errors
		catatan.push(...plan.catatan)
		if (write) {
			await applyActions(pool, plan.actions)
			// Reservasi anggota yang kini nonaktif (lulusan/hilang
			// dari pusat) dibatalkan supaya tidak menyumbat antrean;
			// eksemplar siap diteruskan ke antrean aktif berikutnya.
			const dibatalkan = await cancelReservationsOfDeactivatedMembers(pool)
			if (dibatalkan > 0) {
				catatan.push(
					`${dibatalkan} reservasi anggota nonaktif dibatalkan; antrean diteruskan ke anggota aktif berikutnya.`,
				)
			}
		} else {
			catatan.push(
				`Simulasi: ${plan.actions.length} perubahan direncanakan, tidak ada data master yang ditulis.`,
			)
		}
		await syncCentralPhotos(
			pool,
			client,
			token,
			central,
			write,
			errors,
			catatan,
		)
		return finish('selesai')
	} catch (e) {
		errors.push({
			entitas: 'sync',
			kunci: '-',
			pesan:
				e instanceof Error ? e.message : 'Terjadi kesalahan saat sinkronisasi.',
		})
		return finish('gagal')
	}
}
