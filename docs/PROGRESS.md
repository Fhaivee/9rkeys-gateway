# MAG (My AI Guah) / 9rkeys-gateway: Progress Log

Rangkuman semua kerjaan yang udah dilakuin di repo ini, diurutkan per fase. Setiap poin ditautkan ke commit di `main` (https://github.com/Fhaivee/9rkeys-gateway).

- **Live:** https://router.fhaive.online (`/portal` buat customer, `/admin` buat admin, `/v1` buat API)
- **Runtime:** `/home/fhaive/.config/9rkeys-gateway-multitenant` (Docker Compose: `9rkeys-gateway` + `9rkeys-caddy`)
- **Status test terakhir:** `npm test` lolos `72/72`, `0` gagal (commit `8529f1c`)

---

## Arsitektur singkat

```
client ──sk-gw-...──▶ Cloudflare ──▶ Caddy ──▶ gateway (Node 22) ──master key──▶ 9router :20128 ──▶ provider
                                                 │
                                       SQLite (users, plans, cycles, plan_history,
                                        aliases, keys, sessions, logs)
```

- Gak ada dependency runtime npm (pakai `node:sqlite`, `node:crypto`, `fetch` bawaan). Tailwind v4 cuma dipakai pas build CSS (`npm run build:css`).
- `src/server.mjs` buat routing & API, `src/proxy.mjs` buat proxy SSE + hitung token, `src/auth.mjs` buat sesi/OIDC/password, `src/db.mjs` buat skema & migrasi.

---

## Fase 1: Fondasi & publish (13-14 Des)

| Commit | Isi |
|---|---|
| `be2a777` | Publish snapshot gateway yang udah disanitasi |
| `8dd2736` | Sinkron versi v2 multi-tenant, dokumentasi `MASTER_ALLOWED_MODELS` + `allowed_models` di README |

Yang ada di titik ini: login Google, akun `pending` sampai di-ACC admin, paket bulanan per tanggal ACC (Asia/Jakarta), satu kuota bareng untuk semua key di satu akun, rate limit RPM/TPS.

## Fase 2: UI/UX awal & skill desain (14 Des)

| Commit | Isi |
|---|---|
| `04806bf` | Terapin skill design-eng: transisi yang bisa diinterupsi, perbaikan mobile, fix layout shift |
| `8d3e39f` | Redesign admin & portal jadi gaya Bento Console |

## Fase 3: Fitur alokasi token & model (14-15 Des)

| Commit | Isi |
|---|---|
| `cfb18dc` | Input kuota dalam satuan **juta token (M)**, alias model custom (mis. `commandcode/deepseek/...`), picker model live dari 9router |
| `57f2740` | Fix login Google admin yang kelempar ke portal, validasi lebih ketat, fix XSS di alias, tabel mobile |
| `09a2a9e` | Timeout `/v1/models` ke 9router jadi 15 detik + cache 60 detik |
| `0f896cb` | Rapihin TPS/SSE, keamanan alias, `allowed_models` pakai checkbox (gak ngetik manual) |
| `30a03df` | Test regresi buat tabrakan alias dan TPS ke-deduct dobel |
| `2c51274` | Cache + pre-warm `/v1/models` dengan fallback ke master ceiling (fix timeout dari 9router) |
| `02dc441` | Alias custom bisa langsung dipilih di `allowed_models` |
| `2106fef` | RPM kosong otomatis pakai `DEFAULT_RPM` (60), modal buat edit alias |
| `4e3dc61` | Dropdown target alias cuma nampilin model yang ada di `MASTER_ALLOWED_MODELS` (fix error "di luar master model") |

## Fase 4: Redesign visual (15 Des)

| Commit | Isi |
|---|---|
| `5266e21` | Spin-off desain dari referensi DESIGN.md (black velvet) |
| `d7e01af` | Migrasi ke Tailwind CSS v4 terkompilasi dengan token `@theme` |
| `e346749` | Hero homepage dirapihin |
| `16eca57` | Prism 3D glassmorphic interaktif ngikutin kursor + reveal saat scroll |
| `7baf2e5` | Prism berubah bentuk pas scroll (prism, piramida, bintang), CTA "Minta akses" ke fhaive.online, link admin disembunyiin dari homepage |
| `234427f` | Dashboard customer & admin dibikin hidup: backdrop ambient, prism telemetri, tooltip chart |
| `2581269` | Dua badge live digabung jadi satu `#statusPill` |
| `4b2828d` | Favicon prism gradasi di tab browser |

## Fase 5: Infra, keamanan & performa (15 Des)

| Commit | Isi |
|---|---|
| `6df6d94` | Fix website down: alamat Caddy Tailscale & public site dijadiin variabel env |
| `17fe93b` | Hardening URI/proxy (tolak `%2e`, `..`, `\` di `/v1`), ETag + 304 buat file statis, font gak nge-block render, buang kode mati, animasi prism lebih hemat |

## Fase 6: Paket, riwayat & branding (15 Des)

| Commit | Isi |
|---|---|
| `ee010c8` | Tabel `plan_history`, riwayat paket, **ganti paket langsung di tengah siklus** (opsional reset kuota) |
| `7cdde77` | Rebrand jadi **MAG · My AI Guah**, bahasa Indonesia santai |
| `489fabe` | Hapus semua em dash dari teks UI |

## Fase 7: Autentikasi & sinkron akun (15 Des)

| Commit | Isi |
|---|---|
| `fae57e2` | Bolak-balik `/portal` dan `/admin` gak disuruh login ulang (cookie `gw_admin_user` terpisah dari `gw_user`) |
| `62dd1d6` | Daftar & login pakai **username + password** tanpa Google (`/auth/register`, `/auth/login`, hash `scrypt`) |
| `c2f4b85` | Hotfix migrasi DB (DDL kolom kurang nama, bikin container sempat unhealthy) |
| `26a7eed` | **Sinkron dua arah** akun lokal dan Google: akun Google bisa pasang password, akun lokal bisa sambung Google, semua ke `users.id` yang sama. Ada proteksi konflik biar gak bisa bajak akun lain |
| `9fb39ba` | Fix bug `/admin` balik ke halaman login setelah login Google (syntax error JS di `renderPending`). Ditambah test cek sintaks script inline |

## Fase 8: Portal tabs & live telemetry (15 Des)

| Commit | Isi |
|---|---|
| `8dd45b8` | README ditulis ulang sesuai kondisi project sekarang |
| `eaf0af2` | Tab **Akun** (info akun + sinkronisasi login) biar Dashboard gak penuh |
| `8bc5c8f` | Tab **Riwayat**: tabel riwayat paket (kapan beli/ganti, kuota, RPM) dan riwayat siklus bulanan |
| `8529f1c` | **Live Request Strip**: animasi `Key ━━▶ MAG ━━▶ Model` real-time via SSE (`/api/events`, `/admin/api/events`), nampilin model, status, durasi, token in/out |

---

## Fitur yang sekarang jalan

**Customer (`/portal`)**
- Homepage dengan prism 3D, link minta akses ke fhaive.online
- Login Google atau username/password, akun baru `pending`
- Tab **Dashboard**: kuota, paket, snippet koneksi (cURL/Python/Node), bikin/cabut API key, log request, Live Request Strip
- Tab **Riwayat**: riwayat paket & siklus
- Tab **Akun**: info akun, sambungin Google / bikin login lokal

**Admin (`/admin`)**
- Login Google admin, password `.env`, atau password lokal admin yang udah sinkron
- ACC/tolak/suspend akun, ganti paket (terjadwal atau langsung)
- CRUD paket dengan kuota dalam juta token, RPM default 60, `allowed_models` via checkbox
- Alias model custom (alias ke target 9router)
- Kartu risiko kuota, chart token 14 hari, log, Live Traffic lintas akun

**Gateway (`/v1`)**
- OpenAI-compatible, streaming SSE tanpa buffer
- Whitelist model 2 lapis (`MASTER_ALLOWED_MODELS` + `allowed_models`), alias di-resolve sebelum dikirim ke 9router
- Kuota & RPM dihitung atomik; respons tanpa `usage` diestimasi (`estimated=1`)

---

## Catatan & rencana berikutnya

- **Fallback provider DeepSeek:** rekomendasinya bikin Combo di 9router (provider utama prioritas 1, fallback prioritas 2), masukin nama Combo ke `MASTER_ALLOWED_MODELS`, lalu arahin alias di `/admin` ke Combo itu. `NINE_ROUTER_KEY` tetap sama. Belum dikerjain, nunggu nama Combo.
- **Smoke test end-to-end** sengaja ditunda sesuai permintaan.
- **Batas yang disengaja:** rate limit masih in-memory (single replica), dan respons yang lagi jalan bisa sedikit lewat sisa kuota (dicatat apa adanya, sisa dibulatkan ke 0).
- Dokumen review lama ada di folder `docs/` (`deploy-2026-12-13.md`, `security-review-fixes.md`, dll).
