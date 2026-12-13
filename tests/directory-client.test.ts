import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { loadGezyLoginConfig } from '../src/config.js'
import {
	DirectoryClient,
	directoryConfigured,
	parseClasses,
	parseEnrollments,
	parsePeriod,
	parseProfile,
} from '../src/directory/client.js'

const SESSION_KEY = randomBytes(32).toString('base64')

function configWithSecret(secret: string) {
	return loadGezyLoginConfig({
		SESSION_KEY,
		GEZYLOGIN_CLIENT_SECRET: secret,
	})
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	})
}

describe('klien Directory', () => {
	test('secret kosong = belum dikonfigurasi, token ditolak dengan petunjuk', async () => {
		const config = configWithSecret('')
		expect(directoryConfigured(config)).toBe(false)
		const client = new DirectoryClient(config, async () => {
			throw new Error('tidak boleh dipanggil')
		})
		await expect(client.requestToken()).rejects.toThrow(
			'GEZYLOGIN_CLIENT_SECRET kosong',
		)
	})

	test('token client_credentials scope directory:read', async () => {
		const calls: { url: string; init?: RequestInit }[] = []
		const client = new DirectoryClient(
			configWithSecret('rahasia-uji'),
			async (url, init) => {
				calls.push({ url, init })
				return jsonResponse({ access_token: 'token-uji' })
			},
		)
		expect(await client.requestToken()).toBe('token-uji')
		expect(calls[0]?.url).toBe('https://sso.pakgun.web.id/oauth/token')
		const body = JSON.parse(String(calls[0]?.init?.body)) as Record<
			string,
			string
		>
		expect(body.grant_type).toBe('client_credentials')
		expect(body.client_id).toBe('perpus')
		expect(body.scope).toBe('directory:read')
	})

	test('galat token tidak membocorkan secret', async () => {
		const client = new DirectoryClient(
			configWithSecret('rahasia-uji'),
			async () => jsonResponse({ error: 'invalid_client' }, 401),
		)
		const err = (await client.requestToken().catch((e: unknown) => e)) as Error
		expect(err.message).toContain('menolak kredensial Directory')
		expect(err.message).not.toContain('rahasia-uji')
	})

	test('endpoint data master mengikuti pola GezyKBM', async () => {
		const urls: string[] = []
		const client = new DirectoryClient(
			configWithSecret('rahasia-uji'),
			async (url) => {
				urls.push(url)
				if (url.includes('/periods/active')) {
					return jsonResponse({
						period: { id: 3, academic_year: '2026/2027', semester: 'Ganjil' },
					})
				}
				if (url.includes('/classes?')) return jsonResponse({ classes: [] })
				if (url.includes('/teachers?')) return jsonResponse({ teachers: [] })
				if (url.includes('/student-enrollments?')) {
					return jsonResponse({ enrollments: [] })
				}
				if (url.includes('/students')) return jsonResponse({ students: [] })
				if (url.includes('/users/')) return jsonResponse({ user: null })
				if (url.includes('/school')) return jsonResponse({ name: 'SMP Uji' })
				return jsonResponse({})
			},
		)
		const period = await client.fetchActivePeriod('t')
		expect(period?.id).toBe(3)
		await client.fetchClasses('t', 3)
		await client.fetchTeachers('t', 3)
		await client.fetchEnrollments('t', 3)
		await client.fetchClassStudents('t', 9)
		await client.fetchProfile('t', '42')
		await client.fetchSchool('t')
		await client.fetchUserApps('t', '42')
		expect(urls).toEqual([
			'https://sso.pakgun.web.id/api/directory/periods/active',
			'https://sso.pakgun.web.id/api/directory/classes?period_id=3',
			'https://sso.pakgun.web.id/api/directory/teachers?period_id=3',
			'https://sso.pakgun.web.id/api/directory/student-enrollments?period_id=3',
			'https://sso.pakgun.web.id/api/directory/classes/9/students',
			'https://sso.pakgun.web.id/api/directory/users/42',
			'https://sso.pakgun.web.id/api/directory/school',
			'https://sso.pakgun.web.id/api/directory/users/42/apps',
		])
	})

	test('parsing defensif membuang baris asing', () => {
		expect(parsePeriod(null)).toBeNull()
		expect(parsePeriod({ id: 'x' })).toBeNull()
		expect(
			parseClasses([
				{ id: 1, code: '7.5', name: 'Kelas 7.5', wali: null },
				{ id: 'bukan', code: '7.6' },
				'bukan objek',
			]),
		).toHaveLength(1)
		expect(
			parseEnrollments([
				{ id: 1, student_user_id: 10, class_id: 2, left_at: null },
				{ id: 2, student_user_id: null, class_id: 2 },
			]),
		).toHaveLength(1)
		const profile = parseProfile({
			sub: '10',
			name: 'Murid Uji',
			username: '00123',
			roles: ['murid', 42],
			parents: [{ sub: '99', name: 'Ortu', username: 'ortu' }],
		})
		expect(profile?.roles).toEqual(['murid'])
		expect(profile?.parents).toHaveLength(1)
		expect(profile !== null && Object.hasOwn(profile, 'phone')).toBe(false)
	})
})
