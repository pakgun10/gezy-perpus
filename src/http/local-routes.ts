/**
 * Rute paket mandiri (0.7.0): login lokal, CRUD anggota/kelas
 * lokal, impor CSV anggota, identitas sekolah lokal.
 *
 * Saklar kelola lokal baca-saja GezyLogin (0.6.0) mengunci CRUD
 * anggota/kelas + impor saat false: form disembunyikan UI dan
 * mutasi ditolak 403 LOCAL_MASTER_READ_ONLY di server. Reset
 * sandi, aktif/nonaktif anggota, dan lepas tautan SSO (0.9.3)
 * adalah tuas darurat, tetap boleh. Belum pernah tahu dari
 * pusat = Aktif, jadi mode mandiri selalu bisa mengelola.
 *
 * GET /api/v1/mode tidak butuh sesi: UI memakainya sebelum login
 * untuk menyembunyikan tombol SSO/pengalih aplikasi di mode
 * mandiri dan menampilkan nama sekolah yang benar.
 */

import { Elysia } from 'elysia'
import {
	authenticateLocal,
	changeOwnPassword,
	MIN_PASSWORD_LENGTH,
} from '../auth/local.js'
import type { SessionService } from '../auth/sessions.js'
import { cancelReservationsOfDeactivatedMembers } from '../circulation/service.js'
import type { GezyLoginConfig } from '../config.js'
import type { DbPool } from '../db/pool.js'
import { lepasTautanSso, listLepasTautanLog } from '../local/lepas-tautan.js'
import {
	createLocalClass,
	createLocalMember,
	deleteLocalClass,
	deleteLocalMember,
	importMembersCsv,
	MEMBER_CSV_TEMPLATE,
	resetMemberPassword,
	setMemberStatus,
	updateLocalClass,
	updateLocalMember,
} from '../local/members.js'
import type { SchoolNameService } from '../school/school-name.js'
import { AppError, UnauthorizedError, ValidationError } from './errors.js'
import { requireRole, resolvePrincipal } from './principal.js'

export interface LocalDeps {
	readonly sessions: SessionService
	readonly config: GezyLoginConfig
	readonly schoolName: SchoolNameService
}

function bodyObject(body: unknown): Record<string, unknown> {
	return typeof body === 'object' && body !== null
		? (body as Record<string, unknown>)
		: {}
}

function idParam(value: string): number {
	const id = Number(value)
	if (!Number.isInteger(id) || id < 1) {
		throw new ValidationError('Id tidak sah')
	}
	return id
}

export function createLocalApp(pool: DbPool, deps: LocalDeps) {
	/** Gerbang saklar: hanya false tegas dari pusat yang mengunci. */
	async function requireLocalMasterActive(): Promise<void> {
		const school = await deps.schoolName.current()
		if (school.localMasterManagement === false) {
			throw new AppError(
				403,
				'LOCAL_MASTER_READ_ONLY',
				'Kelola pengguna & kelas lokal sedang baca-saja dari GezyLogin; perubahan manual ditolak. Kelola data master di Panel Admin GezyLogin, lalu sinkronkan. Saklarnya diubah superadmin di Panel Admin GezyLogin > Klien Aplikasi.',
			)
		}
	}

	async function requireAdmin(request: Request) {
		const principal = await resolvePrincipal(pool, deps.sessions, request)
		requireRole(principal, ['admin'], 'Kelola anggota/kelas lokal khusus admin')
		return principal
	}

	return (
		new Elysia()
			.get('/api/v1/mode', async () => {
				const school = await deps.schoolName.current()
				return {
					integrated: deps.config.integrated,
					name: school.name,
					footerText: school.footerText,
					localMasterManagement: school.localMasterManagement,
				}
			})
			.post('/auth/local/login', async ({ body, set }) => {
				const b = bodyObject(body)
				const username = typeof b.username === 'string' ? b.username.trim() : ''
				const password = typeof b.password === 'string' ? b.password : ''
				if (username === '' || password === '') {
					throw new ValidationError('Username dan kata sandi wajib diisi')
				}
				const user = await authenticateLocal(pool, username, password)
				if (user === null) {
					throw new UnauthorizedError('Username atau kata sandi salah')
				}
				const session = await deps.sessions.createLocalSession(user.id)
				set.headers['set-cookie'] = session.cookie
				return {
					ok: true,
					mustChangePassword: user.mustChangePassword,
					user: {
						id: user.id,
						fullName: user.fullName,
						username: user.username,
						role: user.role,
					},
				}
			})
			.post('/auth/local/change-password', async ({ request, body }) => {
				const principal = await resolvePrincipal(pool, deps.sessions, request)
				const b = bodyObject(body)
				const currentPassword =
					typeof b.currentPassword === 'string' ? b.currentPassword : ''
				const newPassword =
					typeof b.newPassword === 'string' ? b.newPassword : ''
				if (newPassword.length < MIN_PASSWORD_LENGTH) {
					throw new ValidationError(
						`Kata sandi baru minimal ${MIN_PASSWORD_LENGTH} karakter`,
					)
				}
				if (newPassword === currentPassword) {
					throw new ValidationError(
						'Kata sandi baru harus berbeda dari kata sandi lama',
					)
				}
				const ok = await changeOwnPassword(
					pool,
					principal.id,
					currentPassword,
					newPassword,
				)
				if (!ok) {
					throw new UnauthorizedError(
						'Kata sandi lama salah, atau akun ini belum punya kata sandi lokal',
					)
				}
				return { ok: true }
			})
			// --- Anggota lokal (admin) -------------------------------------
			.post('/api/v1/admin/members', async ({ request, body, set }) => {
				await requireAdmin(request)
				await requireLocalMasterActive()
				const b = bodyObject(body)
				const created = await createLocalMember(pool, {
					fullName: b.fullName,
					username: b.username,
					role: b.role,
					classId: b.classId,
					phone: b.phone,
					email: b.email,
					password: b.password,
				})
				set.status = 201
				return created
			})
			.patch('/api/v1/admin/members/:id', async ({ request, params, body }) => {
				await requireAdmin(request)
				await requireLocalMasterActive()
				const b = bodyObject(body)
				return updateLocalMember(pool, idParam(params.id), {
					fullName: b.fullName,
					username: b.username,
					role: b.role,
					classId: b.classId,
					phone: b.phone,
					email: b.email,
				})
			})
			.post(
				'/api/v1/admin/members/:id/status',
				async ({ request, params, body }) => {
					const principal = await requireAdmin(request)
					// Tuas darurat: tidak dikunci saklar.
					const hasil = await setMemberStatus(
						pool,
						principal.id,
						idParam(params.id),
						bodyObject(body).status,
					)
					if (hasil.status === 'deactivated') {
						// Reservasi anggota nonaktif dibatalkan (0.9.0)
						// supaya tidak menyumbat antrean; kegagalan
						// sweep tidak menggagalkan penonaktifan —
						// pekerjaan berkala mengulanginya.
						await cancelReservationsOfDeactivatedMembers(pool).catch(
							() => undefined,
						)
					}
					return hasil
				},
			)
			.post(
				'/api/v1/admin/members/:id/reset-password',
				async ({ request, params, body }) => {
					await requireAdmin(request)
					// Tuas darurat: tidak dikunci saklar.
					return resetMemberPassword(
						pool,
						idParam(params.id),
						bodyObject(body).password,
					)
				},
			)
			.post(
				'/api/v1/admin/members/:id/lepas-tautan',
				async ({ request, params }) => {
					const principal = await requireAdmin(request)
					// Tuas darurat (0.9.3): tidak dikunci saklar
					// baca-saja, membetulkan Baris Gagal bentrok tautan.
					return lepasTautanSso(
						pool,
						{
							id: principal.id,
							fullName: principal.fullName,
							username: principal.username,
						},
						idParam(params.id),
					)
				},
			)
			.get('/api/v1/admin/lepas-tautan-log', async ({ request }) => {
				await requireAdmin(request)
				return { entries: await listLepasTautanLog(pool) }
			})
			.delete('/api/v1/admin/members/:id', async ({ request, params }) => {
				const principal = await requireAdmin(request)
				await requireLocalMasterActive()
				await deleteLocalMember(pool, principal.id, idParam(params.id))
				return { ok: true }
			})
			.get('/api/v1/admin/members/import/template.csv', async ({ request }) => {
				await requireAdmin(request)
				return new Response(MEMBER_CSV_TEMPLATE, {
					headers: {
						'content-type': 'text/csv; charset=utf-8',
						'content-disposition':
							'attachment; filename="templat-anggota-gezyperpus.csv"',
					},
				})
			})
			.post('/api/v1/admin/members/import', async ({ request, body }) => {
				await requireAdmin(request)
				await requireLocalMasterActive()
				// Unggah berkas (multipart, field "file") cara utama;
				// tempel teks JSON {csv} pilihan kedua.
				let csvText: string | null = null
				const b = bodyObject(body)
				if (b.file instanceof File) {
					csvText = await b.file.text()
				} else if (typeof b.csv === 'string') {
					csvText = b.csv
				}
				if (csvText === null || csvText.trim() === '') {
					throw new ValidationError(
						'Unggah berkas CSV (field file) atau tempel teks CSV (field csv)',
					)
				}
				return importMembersCsv(pool, csvText)
			})
			// --- Kelas lokal (admin) ---------------------------------------
			.post('/api/v1/admin/classes', async ({ request, body, set }) => {
				await requireAdmin(request)
				await requireLocalMasterActive()
				const b = bodyObject(body)
				const created = await createLocalClass(pool, {
					name: b.name,
					gradeLevel: b.gradeLevel,
				})
				set.status = 201
				return created
			})
			.patch('/api/v1/admin/classes/:id', async ({ request, params, body }) => {
				await requireAdmin(request)
				await requireLocalMasterActive()
				const b = bodyObject(body)
				return updateLocalClass(pool, idParam(params.id), {
					name: b.name,
					gradeLevel: b.gradeLevel,
				})
			})
			.delete('/api/v1/admin/classes/:id', async ({ request, params }) => {
				await requireAdmin(request)
				await requireLocalMasterActive()
				await deleteLocalClass(pool, idParam(params.id))
				return { ok: true }
			})
			// --- Identitas sekolah lokal (admin) ---------------------------
			.put('/api/v1/admin/school-identity', async ({ request, body }) => {
				await requireAdmin(request)
				const b = bodyObject(body)
				const name = typeof b.name === 'string' ? b.name : null
				const footerText =
					typeof b.footerText === 'string' ? b.footerText : null
				if ((name === null || name.trim() === '') && footerText === null) {
					throw new ValidationError('Nama sekolah wajib diisi')
				}
				await deps.schoolName.storeLocalProfile({ name, footerText })
				return deps.schoolName.current()
			})
	)
}
