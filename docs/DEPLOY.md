# Deploy Gezy-Perpus di VPS

Pola yang sama dengan GezyKBM: Cloudflare → Nginx → Bun di
`127.0.0.1:3026`, MariaDB 10.11, systemd. HTTPS origin memakai
sertifikat Let's Encrypt.

## 1. Database

```sql
CREATE DATABASE gezyperpus CHARACTER SET utf8mb4;
CREATE USER 'gezyperpus'@'127.0.0.1' IDENTIFIED BY '<sandi-kuat>';
GRANT ALL PRIVILEGES ON gezyperpus.* TO 'gezyperpus'@'127.0.0.1';
FLUSH PRIVILEGES;
```

## 2. Kode dan .env

```bash
sudo mkdir -p /srv/gezyperpus
sudo chown "$USER" /srv/gezyperpus
git clone git@github.com:pakgun10/gezy-perpus.git /srv/gezyperpus
cd /srv/gezyperpus
bun install --frozen-lockfile
cp .env.example .env
```

Isi `.env`: `DB_PASSWORD` sesuai langkah 1 dan `SESSION_KEY`
base64 32 byte:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

`GEZYLOGIN_CLIENT_SECRET` dikosongkan dulu (klien public + PKCE).
Jangan commit `.env`.

## 3. Migrasi

```bash
cd /srv/gezyperpus && bun run migrate
```

## 4. systemd

`/etc/systemd/system/gezyperpus.service`:

```ini
[Unit]
Description=Gezy-Perpus
After=network.target mariadb.service

[Service]
WorkingDirectory=/srv/gezyperpus
EnvironmentFile=/srv/gezyperpus/.env
ExecStart=/home/<user>/.bun/bin/bun run src/index.ts
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now gezyperpus
curl -s http://127.0.0.1:3026/health
```

Harus menjawab `{"status":"ok","db":"ok","version":"0.1.0"}`.

## 5. Nginx

Vhost `perpus.pakgun.web.id` meneruskan **semua** rute ke aplikasi
(UI disajikan aplikasi, bukan statis Nginx — pelajaran dari
GezyKBM: `/api/*` dan `/auth/*` yang tidak diteruskan akan
mengembalikan HTML, bukan respons aplikasi):

```nginx
server {
    server_name perpus.pakgun.web.id;
    # ssl_certificate ... (Let's Encrypt)

    location / {
        proxy_pass http://127.0.0.1:3026;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

```bash
sudo nginx -t && sudo systemctl reload nginx
curl -s https://perpus.pakgun.web.id/health
```

## 6. Klien GezyLogin

Di Panel Admin GezyLogin daftarkan klien `perpus` sebagai
**public client** dulu:

- redirect URI: `https://perpus.pakgun.web.id/auth/callback`
- sso_start_url: `https://perpus.pakgun.web.id/auth/sso/start`

Confidential + secret menyusul di 0.2.0, sesudah aplikasi
ter-deploy dan siap membaca `GEZYLOGIN_CLIENT_SECRET`. Jangan
membalik urutan: klien confidential tanpa secret di .env membuat
login SSO gagal.

## Update berikutnya

```bash
cd /srv/gezyperpus
git pull
bun install --frozen-lockfile
bun run migrate
sudo systemctl restart gezyperpus
```
