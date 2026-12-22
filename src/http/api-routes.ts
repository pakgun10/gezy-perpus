/**
 * Rute API /api/v1 (0.2.0) — semua butuh sesi (lihat principal.ts).
 *
 * GET  /api/v1/school            nama sekolah + footer pusat (cache)
 * GET  /api/v1/apps              pengalih aplikasi header
 * GET  /api/v1/dashboard         ringkasan beranda data asli
 * GET  /api/v1/members           daftar anggota (admin/petugas/guru)
 * GET  /api/v1/classes           daftar kelas untuk filter
 * PATCH /api/v1/members/:id/role tetapkan/lepas petugas (admin)
 * GET  /api/v1/admin/sync        status konfigurasi + riwayat (admin)
 * POST /api/v1/admin/sync/simulasi  dry-run, laporan langsung
 * POST /api/v1/admin/sync        terapkan di latar belakang (202)
 */

import { Elysia } from 'elysia'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { AppsCache, centralSubOf, fetchUserApps } from '../apps/app-switcher.js'
import type { Role } from '../auth/gezylogin.js'
import type { SessionService } from '../auth/sessions.js'
import type { GezyLoginConfig } from '../config.js'
import type { DbPool } from '../db/pool.js'
import {
	directoryConfigured,
	type FetchFn,
	SYNC_NOT_CONFIGURED_HINT,
} from '../directory/client.js'
import {
	failStaleRuns,
	listSyncRuns,
	runSync,
	startSync,
} from '../directory/sync.js'
import type { SchoolNameService } from '../school/school-name.js'
import { createCatalogApp } from './catalog-routes.js'
import { createCirculationApp } from './circulation-routes.js'
import { ConflictError, NotFoundError, ValidationError } from './errors.js'
import { createLocalApp } from './local-routes.js'
import { requireRole, resolvePrincipal } from './principal.js'
import { createReportApp } from './report-routes.js'

export interface ApiDeps {
	readonly sessions: SessionService
	readonly config: GezyLoginConfig
	readonly schoolName: SchoolNameService
	readonly fetchFn?: FetchFn
}

const MEMBER_READERS: readonly Role[] = ['admin', 'petugas', 'guru']

function intParam(value: unknown, fallback: number, max: number): number {
	const n = Number(value)
	if (!Number.isInteger(n) || n < 1) return fallback
	return Math.min(n, max)
}

function likePattern(search: string): string {
	return `%${search.replace(/[%_\\]/g, '\\$&')}%`
}

interface MemberRow extends RowDataPacket {
	id: number
	full_name: string
	username: string | null
	phone: string | null
	email: string | null
	role: Role
	central_role: string | null
	role_override: number
	status: string
	central_user_id: number | null
	idp_subject: string | null
	has_local_password: number
	class_id: number | null
	class_name: string | null
}

export function createApiApp(pool: DbPool, deps: ApiDeps) {
	const appsCache = new AppsCache()
	const configured = directoryConfigured(deps.config)
	const refreshSchoolName = (token: string, write: boolean) =>
		deps.schoolName.refreshWithToken(token, write)
	const syncNotConfigured = {
		error: { code: 'SYNC_NOT_CONFIGURED', message: SYNC_NOT_CONFIGURED_HINT },
	}

	return new Elysia()
		.get('/api/v1/school', async ({ request }) => {
			await resolvePrincipal(pool, deps.sessions, request)
			return deps.schoolName.current()
		})
		.get('/api/v1/apps', async ({ request }) => {
			const principal = await resolvePrincipal(pool, deps.sessions, request)
			if (!deps.config.integrated) {
				// Mode mandiri: tidak ada pengalih aplikasi/portal.
				return {
					apps: [],
					portal: '',
					source: 'fallback' as const,
					schoolName: null,
					schoolFooterText: null,
					schoolLocalMasterManagement: null,
				}
			}
			const sub = centralSubOf({
				centralUserId: principal.centralUserId,
				idpSubject: principal.idpSubject,
			})
			const result = await fetchUserApps(
				deps.config,
				sub,
				deps.fetchFn,
				appsCache,
			)
			if (
				result.schoolName !== null ||
				result.schoolFooterText !== null ||
				result.schoolLocalMasterManagement !== null
			) {
				await deps.schoolName.storeProfile({
					name: result.schoolName,
					footerText: result.schoolFooterText,
					localMasterManagement: result.schoolLocalMasterManagement,
				})
			}
			return result
		})
		.get('/api/v1/dashboard', async ({ request }) => {
			const principal = await resolvePrincipal(pool, deps.sessions, request)
			const [roleRows] = await pool.query<
				(RowDataPacket & { role: Role; total: number })[]
			>(
				"SELECT role, COUNT(*) AS total FROM users WHERE status = 'active' GROUP BY role",
			)
			const members: Record<Role, number> = {
				admin: 0,
				petugas: 0,
				guru: 0,
				murid: 0,
			}
			for (const row of roleRows) members[row.role] = Number(row.total)
			const [classRows] = await pool.query<
				(RowDataPacket & { total: number })[]
			>(
				`SELECT COUNT(*) AS total FROM classes
				 WHERE term_id = (SELECT MAX(id) FROM terms)`,
			)
			// Nama periode aktif (term terakhir, konvensi MAX(id) di
			// seluruh aplikasi) untuk label hitungan beranda.
			const [termRows] = await pool.query<(RowDataPacket & { name: string })[]>(
				'SELECT name FROM terms ORDER BY id DESC LIMIT 1',
			)
			const [enrolRows] = await pool.query<
				(RowDataPacket & { total: number })[]
			>(
				"SELECT COUNT(*) AS total FROM enrollments WHERE status = 'active' AND term_id = (SELECT MAX(id) FROM terms)",
			)
			const [catalogRows] = await pool.query<
				(RowDataPacket & {
					titles: number
					copies: number
					available: number
				})[]
			>(
				`SELECT (SELECT COUNT(*) FROM books) AS titles,
					COUNT(cp.id) AS copies,
					SUM(CASE WHEN cp.status = 'tersedia' AND cp.\`condition\` = 'baik'
						THEN 1 ELSE 0 END) AS available
				 FROM copies cp`,
			)
			// Ringkasan sirkulasi: petugas/admin global, peran lain
			// hanya pinjaman/reservasi sendiri.
			const isStaff = principal.role === 'admin' || principal.role === 'petugas'
			const loanScope = isStaff ? '' : 'AND member_id = ?'
			const loanParams = isStaff ? [] : [principal.id]
			const [circRows] = await pool.query<
				(RowDataPacket & {
					active: number
					overdue: number
					due_soon: number
					ready: number
				})[]
			>(
				`SELECT
					(SELECT COUNT(*) FROM loans
					 WHERE status = 'aktif' ${loanScope}) AS active,
					(SELECT COUNT(*) FROM loans
					 WHERE status = 'aktif' AND due_at < NOW()
					 ${loanScope}) AS overdue,
					(SELECT COUNT(*) FROM loans
					 WHERE status = 'aktif' AND due_at >= NOW()
					   AND due_at <= NOW() + INTERVAL 3 DAY
					 ${loanScope}) AS due_soon,
					(SELECT COUNT(*) FROM reservations
					 WHERE status = 'siap' ${loanScope}) AS ready`,
				[...loanParams, ...loanParams, ...loanParams, ...loanParams],
			)
			await failStaleRuns(pool)
			const runs = await listSyncRuns(pool, 1)
			return {
				circulation: {
					active: Number(circRows[0]?.active ?? 0),
					overdue: Number(circRows[0]?.overdue ?? 0),
					dueSoon: Number(circRows[0]?.due_soon ?? 0),
					readyReservations: Number(circRows[0]?.ready ?? 0),
					scope: isStaff ? 'semua' : 'saya',
				},
				catalog: {
					titles: Number(catalogRows[0]?.titles ?? 0),
					copies: Number(catalogRows[0]?.copies ?? 0),
					available: Number(catalogRows[0]?.available ?? 0),
				},
				members,
				termName: termRows[0]?.name ?? null,
				classes: Number(classRows[0]?.total ?? 0),
				activeEnrollments: Number(enrolRows[0]?.total ?? 0),
				syncConfigured: configured,
				lastSync: runs[0] ?? null,
			}
		})
		.get('/api/v1/classes', async ({ request }) => {
			const principal = await resolvePrincipal(pool, deps.sessions, request)
			requireRole(
				principal,
				MEMBER_READERS,
				'Daftar kelas khusus admin, petugas, dan guru',
			)
			const [rows] = await pool.query<
				(RowDataPacket & {
					id: number
					name: string
					grade_level: number
					central_id: number | null
					homeroom_name: string | null
					students: number
				})[]
			>(
				`SELECT c.id, c.name, c.grade_level, c.central_id,
				        w.full_name AS homeroom_name,
				        COUNT(e.id) AS students
				 FROM classes c
				 LEFT JOIN users w ON w.id = c.homeroom_teacher_id
				 LEFT JOIN enrollments e
				   ON e.class_id = c.id AND e.status = 'active'
				 WHERE c.term_id = (SELECT MAX(id) FROM terms)
				 GROUP BY c.id, c.name, c.grade_level, c.central_id, w.full_name
				 ORDER BY c.grade_level, c.name`,
			)
			return {
				classes: rows.map((r) => ({
					id: r.id,
					name: r.name,
					gradeLevel: Number(r.grade_level),
					homeroomTeacher: r.homeroom_name,
					students: Number(r.students),
					// Kelas lokal (0.7.0) boleh diubah/dihapus admin;
					// kelas pusat cermin GezyLogin.
					local: r.central_id === null,
				})),
			}
		})
		.get('/api/v1/members', async ({ request, query }) => {
			const principal = await resolvePrincipal(pool, deps.sessions, request)
			requireRole(
				principal,
				MEMBER_READERS,
				'Daftar anggota khusus admin, petugas, dan guru',
			)
			const page = intParam(query.page, 1, 100000)
			const pageSize = intParam(query.pageSize, 25, 100)
			const where: string[] = []
			const params: unknown[] = []
			const search = typeof query.search === 'string' ? query.search.trim() : ''
			if (search !== '') {
				where.push('(u.full_name LIKE ? OR u.username LIKE ?)')
				params.push(likePattern(search), likePattern(search))
			}
			const role = typeof query.role === 'string' ? query.role : ''
			if (role !== '') {
				if (!['admin', 'petugas', 'guru', 'murid'].includes(role)) {
					throw new ValidationError(`Peran tidak dikenal: ${role}`)
				}
				where.push('u.role = ?')
				params.push(role)
			}
			const status = typeof query.status === 'string' ? query.status : ''
			if (status !== '') {
				if (status !== 'active' && status !== 'deactivated') {
					throw new ValidationError(`Status tidak dikenal: ${status}`)
				}
				where.push('u.status = ?')
				params.push(status)
			}
			const classId = Number(query.classId)
			if (Number.isInteger(classId) && classId > 0) {
				where.push('e.class_id = ?')
				params.push(classId)
			}
			const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
			const fromSql = `FROM users u
				LEFT JOIN enrollments e
				  ON e.student_id = u.id AND e.status = 'active' AND e.term_id = (SELECT MAX(id) FROM terms)
				LEFT JOIN classes c ON c.id = e.class_id`
			const [countRows] = await pool.query<
				(RowDataPacket & { total: number })[]
			>(`SELECT COUNT(*) AS total ${fromSql} ${whereSql}`, params)
			const total = Number(countRows[0]?.total ?? 0)
			const [rows] = await pool.query<MemberRow[]>(
				`SELECT u.id, u.full_name, u.username, u.phone, u.email, u.role,
				        u.central_role, u.role_override, u.status,
				        u.central_user_id, u.idp_subject,
				        (u.password_hash IS NOT NULL) AS has_local_password,
				        e.class_id, c.name AS class_name
				 ${fromSql} ${whereSql}
				 ORDER BY u.full_name, u.id
				 LIMIT ? OFFSET ?`,
				[...params, pageSize, (page - 1) * pageSize],
			)
			return {
				members: rows.map((r) => ({
					id: r.id,
					fullName: r.full_name,
					username: r.username,
					phone: r.phone,
					email: r.email,
					role: r.role,
					centralRole: r.central_role,
					roleOverride: Number(r.role_override) === 1,
					status: r.status,
					central:
						r.central_user_id !== null ||
						(r.idp_subject !== null && r.idp_subject !== ''),
					// Akun pusat persisnya hanya untuk admin (alat
					// Lepas tautan 0.9.3); guru/petugas cukup tahu
					// tertaut atau tidak.
					centralUserId: principal.role === 'admin' ? r.central_user_id : null,
					centralSubject: principal.role === 'admin' ? r.idp_subject : null,
					hasLocalPassword: Number(r.has_local_password) === 1,
					classId: r.class_id,
					className: r.class_name,
				})),
				page,
				pageSize,
				total,
				totalPages: Math.max(1, Math.ceil(total / pageSize)),
			}
		})
		.patch('/api/v1/members/:id/role', async ({ request, params, body }) => {
			const principal = await resolvePrincipal(pool, deps.sessions, request)
			requireRole(principal, ['admin'], 'Ubah peran khusus admin')
			const id = Number(params.id)
			if (!Number.isInteger(id) || id < 1) {
				throw new ValidationError('Id anggota tidak sah')
			}
			const petugas =
				typeof body === 'object' && body !== null && 'petugas' in body
					? (body as { petugas: unknown }).petugas
					: undefined
			if (typeof petugas !== 'boolean') {
				throw new ValidationError('Isi { "petugas": true|false }')
			}
			const [rows] = await pool.query<
				(RowDataPacket & {
					id: number
					full_name: string
					role: Role
					central_role: string | null
					role_override: number
					status: string
				})[]
			>(
				'SELECT id, full_name, role, central_role, role_override, status FROM users WHERE id = ?',
				[id],
			)
			const user = rows[0]
			if (user === undefined) throw new NotFoundError('Anggota tidak ditemukan')
			if (petugas) {
				if (user.status !== 'active') {
					throw new ConflictError(
						'Anggota nonaktif tidak bisa dijadikan petugas',
					)
				}
				// Flag melekat pada orang (0.8.0): sedang admin titipan
				// app_admin pun flag boleh dipasang; peran tampil tetap
				// admin, pin petugas berlaku lagi sesudah lingkup dicabut.
				const roleTampil = user.role === 'admin' ? 'admin' : 'petugas'
				await pool.query<ResultSetHeader>(
					'UPDATE users SET role = ?, role_override = 1, role_override_role = ? WHERE id = ?',
					[roleTampil, 'petugas', id],
				)
				return {
					id,
					fullName: user.full_name,
					role: roleTampil,
					roleOverride: true,
				}
			}
			if (Number(user.role_override) !== 1) {
				throw new ConflictError('Anggota ini tidak punya peran lokal petugas')
			}
			if (user.central_role === null) {
				throw new ConflictError(
					'Peran pusat anggota ini belum diketahui; jalankan sinkronisasi dulu, lalu lepas peran petugasnya',
				)
			}
			await pool.query<ResultSetHeader>(
				'UPDATE users SET role = ?, role_override = 0, role_override_role = NULL WHERE id = ?',
				[user.central_role, id],
			)
			return {
				id,
				fullName: user.full_name,
				role: user.central_role,
				roleOverride: false,
			}
		})
		.get('/api/v1/admin/sync', async ({ request }) => {
			const principal = await resolvePrincipal(pool, deps.sessions, request)
			requireRole(principal, ['admin'], 'Sinkronisasi data master khusus admin')
			await failStaleRuns(pool)
			return {
				configured,
				issuer: deps.config.issuer,
				clientId: deps.config.clientId,
				hint: configured ? null : SYNC_NOT_CONFIGURED_HINT,
				runs: await listSyncRuns(pool, 10),
			}
		})
		.post('/api/v1/admin/sync/simulasi', async ({ request, set }) => {
			const principal = await resolvePrincipal(pool, deps.sessions, request)
			requireRole(principal, ['admin'], 'Sinkronisasi data master khusus admin')
			if (!configured) {
				set.status = 409
				return syncNotConfigured
			}
			const report = await runSync(pool, deps.config, {
				mode: 'simulasi',
				triggeredBy: { id: principal.id },
				fetchFn: deps.fetchFn,
				refreshSchoolName,
			})
			return { report }
		})
		.post('/api/v1/admin/sync', async ({ request, set }) => {
			const principal = await resolvePrincipal(pool, deps.sessions, request)
			requireRole(principal, ['admin'], 'Sinkronisasi data master khusus admin')
			if (!configured) {
				set.status = 409
				return syncNotConfigured
			}
			const result = await startSync(pool, deps.config, {
				mode: 'terapkan',
				triggeredBy: { id: principal.id },
				fetchFn: deps.fetchFn,
				refreshSchoolName,
			})
			set.status = result.started ? 202 : 409
			return result
		})
		.use(
			createLocalApp(pool, {
				sessions: deps.sessions,
				config: deps.config,
				schoolName: deps.schoolName,
			}),
		)
		.use(createCatalogApp(pool, deps.sessions))
		.use(createCirculationApp(pool, deps.sessions))
		.use(createReportApp(pool, deps.sessions))
}
