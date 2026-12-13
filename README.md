# Gezy-Perpus

Aplikasi perpustakaan sekolah — Bun + Elysia + TypeScript + MariaDB.
SSO dan data master dari GezyLogin (issuer
`https://sso.pakgun.web.id`, klien `perpus`, rute mulai SSO
`https://perpus.pakgun.web.id/auth/sso/start`).

Peran: `admin`, `petugas`, `guru`, `murid`.

Rencana lengkap: `docs/RENCANA.md` (disetujui owner 2026-12-13).

## Status 0.1.0 — fondasi

- Konfigurasi env fail-fast + konfigurasi GezyLogin (klien
  confidential opsional lewat `GEZYLOGIN_CLIENT_SECRET`).
- Migrasi `001_init.sql`: users (dengan `role_override` untuk
  peran lokal petugas), sessions, login_states, app_settings,
  sync_runs.
- SSO OIDC authorization code + PKCE S256: `/auth/sso/start`,
  `/auth/login` (alias), `/auth/callback`, `/auth/logout`,
  `/auth/me`. Sesi server-side, token terenkripsi AES-256-GCM.
- `GET /health`, shell UI (sidebar, pengalih aplikasi placeholder
  Portal, navigasi bawah HP, footer baku dua baris, tema
  terang/gelap) dengan menu placeholder berlabel.
- Tes unit tanpa MariaDB: `bun test` (18 tes), `bun run
  typecheck`, `bun run lint`.

Belum terverifikasi live: login SSO menunggu klien `perpus`
terdaftar di GezyLogin dan routing vhost `perpus.pakgun.web.id`
ke aplikasi ini. Sinkronisasi Directory menyusul di 0.2.0.

## Menjalankan

```sh
cp .env.example .env   # isi nilai sebenarnya; jangan commit .env
bun install
bun run migrate
bun run start
```
