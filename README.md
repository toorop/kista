# Kista

> **Turn any local folder into a serverless Personal Cloud Vault & Off-Site Backup on Cloudflare R2 — browse, read, search, and share your files from anywhere for pennies a month.**

[![License: MIT](https://img.shields.io/badge/License-MIT-d4975a.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20R2-f38020.svg)](https://developers.cloudflare.com/r2/)
[![Zero CDN](https://img.shields.io/badge/Frontend-Zero%20External%20CDN-3fb950.svg)](#features)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178c6.svg)](worker/)

*Kista* (Old Norse / Swedish for *"chest"*) mirrors any local directory on your workstation, NAS, or home server to a private **Cloudflare R2** bucket in near real time as plain, unmodified files — with a 30-day accidental-deletion trash — and puts a fast, **Zero-Trust Progressive Web App** in front of it on a **Cloudflare Worker**.

It started as a disaster-proof off-site backup, and grew into a complete **zero-maintenance personal cloud**: zero open ports on your server, zero external databases, zero vendor lock-in, and **~$0.18/month for 12 GB** of files.

### Why Kista?

- **Near real-time off-site backup** — continuously syncs any local folder (documents, photos, Obsidian vault, Calibre library, Syncthing folder) to private Cloudflare R2 via `rclone` + `inotify`/`fswatch`, with automatic **30-day trash retention**.
- **Scoped link & QR card sharing** — share any file or folder (including entire photo galleries) via unique links with **permanent or timed expiry**, **access limits**, full guest viewing/gallery/ZIP download (or direct download), downloadable **QR PNG cards**, and **OpenGraph preview cards** for WhatsApp, Signal, Telegram, and iMessage.
- **Kindle-style EPUB reader** — built-in paginated e-book reader with swipe/tap page turns, fullscreen Focus mode, Table of Contents, font sizing, and saved reading position.
- **Hybrid PDF viewer (Desktop + Mobile)** — native inline preview on desktop and automatic self-hosted **PDF.js** canvas viewer with HTTP `Range` streaming on Android/iOS & mobile PWA.
- **Obsidian-native Markdown & instant `⌘K` search** — YAML frontmatter, `#tags`, callouts, wikilinks, embedded images, and millisecond full-text search across 18,000+ files with zero database.
- **Photo gallery, slideshow & streaming `.zip`** — switch any photo folder to Gallery view with fullscreen Lightbox/Slideshow, or stream any folder as a `.zip` directly from R2.
- **Zero-Trust security & installable PWA** — protected by **Cloudflare Access** + in-Worker `RS256` JWT verification, Dark & Paper Light themes, and 1-tap pinned notes on mobile.

---

## Screenshots

### Scoped Sharing, QR Code Cards & Active Shares Dashboard
Share any file or folder with expiration timers, access limits, full guest consultation (gallery, previews, `.zip`) or direct download, downloadable PNG QR cards, and instant revocation.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/share-modal.png" alt="Kista Share Link Configuration Modal" />
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/share-qr.png" alt="Kista Generated Share Link and Scannable QR Code" />
    </td>
  </tr>
</table>

![Kista Shared Links Dashboard](docs/screenshots/shares-dashboard.png)

### Photo Gallery & Fullscreen Slideshow
Any folder containing images gets an instant **Gallery** view with lazy-loaded thumbnails, direct download, and a fullscreen **Lightbox & Slideshow** (`←`/`→`, mobile swipe, `Space` play/pause, `F` fullscreen) — available both for you and on shared folder links.

![Kista Photo Gallery Mode](docs/screenshots/gallery.jpg)

### Markdown & Obsidian Reader (Dark Mode)
Formatted YAML frontmatter with clickable `#tags`, resolved wikilinks, persistent collapsible sidebar (`⌘B`), automatic Table of Contents, and Raw/Download/Share controls.

![Kista Markdown Reader in Dark Mode](docs/screenshots/markdown-reader.png)

### Instant Deep Search (`⌘K`)
Unified filename, path, full-text, `#tag`, and `ext:` search across 18,000+ files in milliseconds — with highlighted snippets and zero external database.

![Kista Instant Search Modal](docs/screenshots/search.png)

### Hybrid PDF Viewer (Desktop Native + Mobile PDF.js)
Browse and read large PDF manuals (e.g. 53 MB / 1,817 pages) via HTTP `Range` streaming — native on desktop, automatically rendered with self-hosted PDF.js on mobile and PWA.

![Kista Inline PDF Preview](docs/screenshots/pdf-preview.png)

### Light Mode, Kindle-Style EPUB Reader & Installable Mobile PWA
Switch cleanly between Dark and warm Paper Light modes, read EPUB books page-by-page in fullscreen Focus mode on mobile, or install Kista as a standalone PWA.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/light-explorer.png" alt="Kista File Explorer in Light Mode" />
    </td>
    <td width="25%" valign="top">
      <img src="docs/screenshots/epub-reader-mobile.png" alt="Kista Kindle-Style Paginated EPUB Reader on Mobile" />
    </td>
    <td width="25%" valign="top">
      <img src="docs/screenshots/mobile-pwa.png" alt="Kista Installable Mobile PWA" />
    </td>
  </tr>
</table>

---

## Table of Contents

1. [Features](#features)
2. [Architecture](#architecture)
3. [Quick Install with an AI Coding Agent](#quick-install-with-an-ai-coding-agent)
4. [Manual Installation Guide](#manual-installation-guide)
   - [Prerequisites](#prerequisites)
   - [Step 1 — Cloudflare R2 Bucket, Lifecycle & API Token](#step-1--cloudflare-r2-bucket-lifecycle--api-token)
   - [Step 2 — Install the Sync Engine (`sync/`)](#step-2--install-the-sync-engine-sync)
   - [Step 3 — Deploy the Cloudflare Worker (`worker/`)](#step-3--deploy-the-cloudflare-worker-worker)
   - [Step 4 — Protect with Cloudflare Access (Zero Trust)](#step-4--protect-with-cloudflare-access-zero-trust)
5. [Search Query Syntax](#search-query-syntax)
6. [PWA & Mobile Usage](#pwa--mobile-usage)
7. [Configuration Reference](#configuration-reference)
8. [Scaling Limits & Cost Estimation](#scaling-limits--cost-estimation)
9. [Disaster Recovery & Restoring Files](#disaster-recovery--restoring-files)
10. [Troubleshooting](#troubleshooting)
11. [Development & Testing](#development--testing)
12. [License](#license)

---

## Features

### Sync Engine (`sync/`)
- **Works with any local folder** — personal documents, home server data, Obsidian vaults, photo libraries, or a folder managed by Syncthing.
- **Near real-time event-driven sync** — watches filesystem changes via `inotifywait` on Linux (or `fswatch` on macOS/BSD, plus an optional Syncthing `/rest/events` mode) with configurable **debounce** (default `45s`) and **max-wait cap** (`300s`).
- **Overlap & safety guarantees** — `flock` prevents concurrent runs, `--delete-after` avoids premature deletes on network errors, and a `systemd` timer runs a safety-net sync every 6 hours.
- **30-day accidental deletion protection** — deleted or overwritten files are automatically moved to `_trash/YYYY-MM-DD/...` via `rclone --backup-dir` and purged automatically by an R2 Object Lifecycle Rule after 30 days.
- **Zero-database search & wikilinks index** — a zero-dependency Python 3 script builds two compact gzipped JSON indexes (`_kista/meta.json.gz` and `_kista/fulltext.json.gz`) right after each sync. No D1, KV, or external search service required.

### Read-Only Web Explorer & PWA (`worker/`)
- **Strictly read-only on your backup files** — never modifies or deletes your mirrored files, preventing accidental edits or sync conflicts.
- **Zero external CDN dependencies** — self-contained Cloudflare Worker bundle (`marked`, `DOMPurify`, lazy-loaded `fflate` EPUB reader, lazy-loaded `pdfjs-dist` mobile PDF reader, and local QR code generator), strict `Content-Security-Policy`, and `sandbox` CSP on raw `.html`/`.svg` previews.
- **Rich built-in previewers**:
  - **Markdown & Obsidian**: formatted YAML frontmatter card with clickable `#tags`, GFM tables & task lists, Obsidian callouts (`> [!info]`, `> [!warning]`, etc.), resolved wikilinks `[[Note]]` and embedded images `![[photo.png]]` with lightbox zoom, automatic Table of Contents on wide screens, and Raw/Rendered toggle.
  - **EPUB e-books** *(lazy-loaded)*: built-in EPUB 2 & EPUB 3 reader with **Kindle-style paginated reading mode** (swipe, edge tap zones, `←` / `→` / `Space`, seamless chapter crossing, fullscreen Focus mode `⛶`) + optional **Scroll** toggle, interactive Table of Contents, embedded images/covers, font size controls (`A−` / `A+`), Dark/Light theme adaptation, and exact reading progress saved per book in `localStorage`.
  - **Hybrid PDF reader** *(lazy-loaded)*: native inline browser `<iframe>` on desktop + automatic self-hosted **PDF.js** canvas reader on mobile/PWA (Android Chrome, iOS Safari) with HTTP `Range` streaming, page jump, zoom (`− / Fit / +`), password-protected PDF support, and `Reader / Native` toggle.
  - **CSV / TSV**: interactive sortable and filterable table view (auto-detects `,`, `;`, and tabs) with Table/Raw toggle.
  - **ZIP archives**: inline archive contents inspector reading only the ZIP Central Directory via HTTP `Range` (never downloads the full archive just to list its files).
  - **Images & Gallery mode**: automatic **List / Gallery** toggle on folders containing photos, with lazy-loaded responsive thumbnails and an enhanced **Fullscreen Lightbox & Slideshow** (`←` / `→`, mobile swipe, `Space` play/pause, `F` fullscreen, direct download).
  - **Persistent collapsible sidebar (`⌘B`)**: always-available root folder navigation (plus current folder sibling files when reading) with instant 0 ms toggle and mobile slide-over drawer.
  - **Fast folder browsing**: browser stale-while-revalidate cache + 30s Worker directory cache (with manual `↻` live refresh) for instant navigation even on folders with thousands of subfolders.
  - **Code & text**: monospace with line numbers, wrap toggle, and copy button.
  - **Audio & video**: native player backed by HTTP `Range` (`206 Partial Content`) streaming from R2.
- **Scoped Share Links & QR Cards** *(optional, enabled via `ENABLE_SHARES`)*:
  - Share any **file or folder** via a unique 128-bit token link (`/s/<token>`) with either **Consult & Download** (full Kista guest UI strictly scoped to the shared path — gallery, slideshow, PDF/EPUB/Markdown preview, `.zip` download, zero visibility outside the shared folder) or **Direct Download** mode.
  - Flexible access controls: **Permanent** or time-limited expiration (`1h`, `24h`, `7d`, `30d`, custom) and **Unlimited** or **max N accesses** (1 visit = 1 open via signed HMAC session grant, so browsing a whole gallery and downloading `.zip` uses a single access; messaging link previews and browser prefetches never burn accesses).
  - Local **Share Card PNG** download (`900×1120` Nordic card with title, expiry badge, and scannable QR code — supports direct mobile OS share sheet), automatic **OpenGraph QR PNG card** (`/s/<token>/qr.png`) for rich previews in WhatsApp/Signal/Telegram/iMessage, and a **Shared Links** manager with live counters and instant revocation.
- **Streaming folder `.zip` download** — downloads any folder (including trash snapshots) as a UTF-8 `.zip` streamed directly from R2 with constant ~64 KiB Worker memory usage and configurable safety limits.
- **Deep search (`⌘K` / `/`)** — searches all filenames, paths, Markdown/text full-text content, titles, aliases, headings, and `#tags` with accent-insensitivity, highlighted snippets, scope filtering, type filtering, regex mode, and optional trash search.
- **Mobile-first PWA** — installable on Android/iOS home screens, Dark mode by default + warm Light mode, thumb-friendly mobile navigation bar, and device-local **Pinned (`★`) & Recent** shortcuts (stored in `localStorage`) for 1-tap access to cheat-sheets on the go.
- **Defense-in-depth security** — sits behind **Cloudflare Access (Zero Trust)** AND optionally verifies Cloudflare Access `RS256` JWT signatures + `AUD` directly inside the Worker.

---

## Architecture

```mermaid
flowchart LR
    Local["Local Folder\n(Linux / macOS)"] -->|"inotify / fswatch\n+ debounce + flock"| Sync["rclone sync\n+ kista-index.py"]
    Sync -->|"Plain files +\n_trash/YYYY-MM-DD/ +\n_kista/*.json.gz"| R2["Cloudflare R2\n(Private Bucket +\n30d Lifecycle Rule)"]
    User["Desktop & Mobile\n(Browser / PWA)"] -->|"HTTPS + OTP / IdP"| Access["Cloudflare Access\n(Zero Trust)"]
    Access -->|"Verified JWT"| Worker["Cloudflare Worker\n(Read-Only Explorer,\nSearch, Streaming ZIP)"]
    Worker <-->|"Direct R2 Binding"| R2
```

**Why this design?**
- **Zero lock-in**: Your R2 bucket contains your real files in their original folder hierarchy. Even if you delete the Worker, any S3/R2 tool (`rclone`, AWS CLI, Cloudflare Dashboard) can browse and restore everything immediately.
- **Zero server exposure**: Your home server / workstation only makes outbound HTTPS calls to R2. No open inbound ports, no tunnels, no reverse proxy needed.
- **Tiny footprint**: Runs natively on Linux with `rclone`, `inotify-tools`, `python3`, and `systemd` — no Docker overhead required (though you are free to containerize `sync/` if you run a NAS).

---

## Quick Install with an AI Coding Agent

Don't want to configure everything by hand? Open your favorite AI coding agent (**Claude Code**, **Antigravity**, **Codex**, **Cursor**, etc. — ideally with the Cloudflare MCP or `wrangler` authenticated) in any directory and paste this prompt directly:

```markdown
I want to deploy Kista (https://github.com/toorop/kista) to back up one of my local
folders to Cloudflare R2 and expose the read-only PWA file explorer on a custom
subdomain behind Cloudflare Access (Zero Trust).

First, clone https://github.com/toorop/kista locally (unless we are already inside
the cloned repository). Then work step by step and ask for my confirmation before
each major step:

1. Ask me for:
   - The machine/path of the local folder to back up (local machine or SSH host)
   - My Cloudflare domain and desired subdomain (e.g. kista.example.com)
   - My preferred trash prefix (default: _trash) and site title (default: Kista)
   - The email address(es) allowed to log in via Cloudflare Access

2. Provision Cloudflare R2:
   - Create a private R2 bucket (closest region to me, Standard storage class)
   - Add two R2 Object Lifecycle rules:
     a) Delete objects under `<TRASH_PREFIX>/` after 30 days (2592000s)
     b) Abort incomplete multipart uploads after 7 days (604800s)
   - Guide me to create a scoped R2 API token (Object Read & Write on this bucket ONLY)
     and avoid exposing secrets in chat or git.

3. Install and configure `sync/` natively on the source machine (Linux or macOS):
   - On Linux (Debian/Ubuntu): do NOT use the outdated apt `rclone` package (e.g. 1.60.1
     fails with HTTP 501 on R2 HEAD ?versionId=). Install the latest official rclone
     via https://rclone.org/install.sh and install `inotify-tools`. Copy `sync/` scripts
     to `/usr/local/lib/kista/`, write `/etc/kista/{config.env,rclone.conf,rclone-excludes.txt}`
     with `chmod 600` on `rclone.conf`, raise `fs.inotify.max_user_watches` to `262144`,
     and install/enable the `sync/systemd/` units (`kista-watch.service`, `kista-sync.service`,
     `kista-sync.timer`).
   - On macOS: install `rclone` and `fswatch` via Homebrew (`brew install rclone fswatch`),
     copy `sync/` scripts to `~/.local/lib/kista/`, write `~/.config/kista/{config.env,rclone.conf,rclone-excludes.txt}`
     with `chmod 600` on `rclone.conf`, and install/load the `sync/launchd/` agents
     (`com.kista.watch.plist` and `com.kista.sync.plist`) into `~/Library/LaunchAgents/`.
   - Test R2 connectivity (`rclone lsd`) and launch the initial sync.

4. Secure and deploy `worker/`:
   - FIRST create the Cloudflare Access Self-Hosted application on my chosen subdomain
     with an Allow policy for my email(s) (session duration 720h) and capture its AUD tag.
   - Create `worker/wrangler.jsonc` (git-ignored) from `worker/wrangler.example.jsonc`
     with my bucket, custom domain, `workers_dev: false`, `ACCESS_TEAM_DOMAIN`, and
     `ACCESS_AUD`.
   - Run `npm install`, `npm test`, and `npm run deploy` inside `worker/`.
   - Verify that unauthenticated requests to the custom domain return HTTP 302
     redirecting to Cloudflare Access.

5. Ensure no personal data, domains, IPs, account IDs, or secrets are tracked by git.
```

---

## Manual Installation Guide

### Prerequisites

- A **Cloudflare account** with:
  - A domain managed on Cloudflare DNS
  - **Cloudflare R2** enabled
  - **Cloudflare Zero Trust / Access** enabled (Free tier covers up to 50 users)
- On the **source machine** (Linux primary target; macOS also supported):
  - **`rclone` >= 1.66** (latest official release recommended — see warning below)
  - **`inotify-tools`** on Linux (`apt install inotify-tools`), or **`fswatch`** on macOS (`brew install fswatch`)
  - **`python3`** (3.10+, standard library only)
  - **`flock`** (`util-linux`, preinstalled on Linux)
  - **`curl` & `jq`** (only needed if using optional `syncthing` watch mode)
- On the **machine deploying the Worker**:
  - **Node.js 20+** and `npm`
  - **Wrangler CLI** (`npm i -g wrangler` and `wrangler login`)

> **Important warning for Ubuntu 24.04 / Debian users:**  
> Do **not** install `rclone` via `apt install rclone`. Ubuntu 24.04 ships `rclone 1.60.1`, which triggers `HTTP 501 Not Implemented` errors against Cloudflare R2 (`HEAD ?versionId=...` after `PUT`). Always install the latest official binary:
> ```bash
> curl -fsS https://rclone.org/install.sh | sudo bash
> ```

---

### Step 1 — Cloudflare R2 Bucket, Lifecycle & API Token

1. **Create a private R2 bucket** (e.g. `kista`) in the region closest to you (`Standard` storage class). Keep **Public Development URL (`r2.dev`)** and **Custom Domains** on the bucket **disabled** — all access goes through the Worker.
2. **Add Object Lifecycle Rules** (Bucket → *Settings* → *Object lifecycle rules*):
   - **Rule 1 (`purge-trash-30d`)**: Prefix `_trash/` (or your custom `TRASH_PREFIX`), action **Delete uploaded objects after 30 days**.
   - **Rule 2 (`abort-incomplete-multipart-7d`)**: Prefix *(empty / all objects)*, action **Abort incomplete multipart uploads after 7 days**.
3. **Create a scoped R2 API Token** (*R2* → *Manage R2 API Tokens* → *Create API Token*):
   - **Permissions**: **Object Read & Write** *(least privilege — do not grant Admin permissions)*
   - **Specify bucket(s)**: Apply to **specific buckets only** → select your bucket (`kista`)
   - Note down the **Access Key ID**, **Secret Access Key**, and your **Cloudflare Account ID**.

---

### Step 2 — Install the Sync Engine (`sync/`)

#### 1. Install dependencies (Linux)
```bash
sudo apt-get update && sudo apt-get install -y inotify-tools unzip python3
curl -fsS https://rclone.org/install.sh | sudo bash
rclone version
```

#### 2. Install Kista scripts
```bash
sudo install -d -m 755 /usr/local/lib/kista /etc/kista
sudo install -m 755 sync/kista-sync.sh sync/kista-watch.sh sync/kista-index.py /usr/local/lib/kista/
sudo install -m 644 sync/rclone-excludes.txt.example /etc/kista/rclone-excludes.txt
sudo install -m 644 sync/config.env.example /etc/kista/config.env
```

#### 3. Configure R2 credentials (`/etc/kista/rclone.conf`)
Copy `sync/rclone.conf.example` to `/etc/kista/rclone.conf` and fill in your credentials:
```ini
[kista-r2]
type = s3
provider = Cloudflare
access_key_id = YOUR_R2_ACCESS_KEY_ID
secret_access_key = YOUR_R2_SECRET_ACCESS_KEY
endpoint = https://YOUR_CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com
acl = private
no_check_bucket = true
```
Lock down permissions (replace `YOUR_USER` with the Unix user owning your files):
```bash
sudo chown YOUR_USER:YOUR_USER /etc/kista/rclone.conf
sudo chmod 600 /etc/kista/rclone.conf
```
Test connectivity:
```bash
rclone --config /etc/kista/rclone.conf lsd kista-r2:kista
```

#### 4. Configure `/etc/kista/config.env`
Edit `/etc/kista/config.env` and set at minimum:
```bash
KISTA_SOURCE_DIR="/path/to/your/folder"
KISTA_R2_REMOTE="kista-r2"
KISTA_R2_BUCKET="kista"
KISTA_RCLONE_CONFIG="/etc/kista/rclone.conf"
KISTA_TRASH_PREFIX="_trash"
KISTA_META_PREFIX="_kista"
KISTA_EXCLUDES_FILE="/etc/kista/rclone-excludes.txt"
KISTA_WATCH_MODE="auto"
```

#### 5. Raise `inotify` watch limit (Linux, recommended for large folder trees)
```bash
echo 'fs.inotify.max_user_watches = 262144' | sudo tee /etc/sysctl.d/99-kista-inotify.conf
sudo sysctl -p /etc/sysctl.d/99-kista-inotify.conf
```

#### 6. Install and enable `systemd` units
Replace `YOUR_USER` with your Unix username:
```bash
sed "s/YOUR_USER/$USER/g" sync/systemd/kista-watch.service | sudo tee /etc/systemd/system/kista-watch.service >/dev/null
sed "s/YOUR_USER/$USER/g" sync/systemd/kista-sync.service  | sudo tee /etc/systemd/system/kista-sync.service  >/dev/null
sudo cp sync/systemd/kista-sync.timer /etc/systemd/system/kista-sync.timer

sudo systemctl daemon-reload
sudo systemctl enable --now kista-sync.timer
sudo systemctl enable --now kista-watch.service
```

#### 7. Run the initial sync (optional dry-run first)
```bash
# Optional dry-run preview
/usr/local/lib/kista/kista-sync.sh --dry-run

# Launch initial full sync in background via systemd
sudo systemctl start --no-block kista-sync.service
journalctl -u kista-sync -f
```

---

#### Option B — macOS Installation (Homebrew + `fswatch` + `launchd`)

Kista runs natively on macOS (Apple Silicon and Intel) using **`fswatch`**, **`rclone`**, Python 3, and user **`launchd`** agents (no `sudo` required, and `kista-sync.sh` automatically uses a POSIX `mkdir` lock fallback when `flock` is not installed).

1. **Install dependencies via Homebrew**:
   ```bash
   brew install rclone fswatch
   ```
   *(macOS ships Python 3 via Xcode Command Line Tools — run `python3 --version` to verify, or `brew install python`.)*

2. **Install scripts and configuration templates**:
   ```bash
   mkdir -p ~/.local/lib/kista ~/.config/kista
   install -m 755 sync/kista-sync.sh sync/kista-watch.sh sync/kista-index.py ~/.local/lib/kista/
   cp sync/rclone-excludes.txt.example ~/.config/kista/rclone-excludes.txt
   cp sync/config.env.example ~/.config/kista/config.env
   cp sync/rclone.conf.example ~/.config/kista/rclone.conf
   chmod 600 ~/.config/kista/rclone.conf
   ```

3. **Configure R2 credentials and paths**:
   - Fill in your R2 `access_key_id`, `secret_access_key`, and `endpoint` in `~/.config/kista/rclone.conf`.
   - Edit `~/.config/kista/config.env` and set:
     ```bash
     KISTA_SOURCE_DIR="/Users/YOUR_USER/Documents/MyFolder"
     KISTA_RCLONE_CONFIG="/Users/YOUR_USER/.config/kista/rclone.conf"
     KISTA_EXCLUDES_FILE="/Users/YOUR_USER/.config/kista/rclone-excludes.txt"
     KISTA_WATCH_MODE="auto"   # automatically selects fswatch on macOS
     ```
   - Test connectivity:
     ```bash
     rclone --config ~/.config/kista/rclone.conf lsd kista-r2:kista
     ```

4. **Install and start the `launchd` agents** (real-time watcher + 6h safety-net sync):
   ```bash
   mkdir -p ~/Library/LaunchAgents ~/Library/Logs
   sed "s/YOUR_USER/$USER/g" sync/launchd/com.kista.watch.plist > ~/Library/LaunchAgents/com.kista.watch.plist
   sed "s/YOUR_USER/$USER/g" sync/launchd/com.kista.sync.plist  > ~/Library/LaunchAgents/com.kista.sync.plist

   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.kista.watch.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.kista.sync.plist
   ```

5. **Run the initial sync and check logs**:
   ```bash
   ~/.local/lib/kista/kista-sync.sh --dry-run   # optional preview
   ~/.local/lib/kista/kista-sync.sh             # initial full sync + search index
   tail -f ~/Library/Logs/kista-watch.log
   ```
   *(Tip: if your watched folder is inside `~/Documents`, `~/Desktop`, or `~/Downloads`, macOS may ask once for folder access permissions.)*

---

### Step 3 — Deploy the Cloudflare Worker (`worker/`)

1. Copy the template config (note: `worker/wrangler.jsonc` is ignored by `.gitignore` so personal domains and Access IDs are never committed):
   ```bash
   cd worker
   cp wrangler.example.jsonc wrangler.jsonc
   ```
2. Edit `worker/wrangler.jsonc`:
   - Set `routes[0].pattern` to your subdomain (e.g. `kista.example.com`).
   - Set `r2_buckets[0].bucket_name` to your R2 bucket name.
   - Ensure `TRASH_PREFIX` and `META_PREFIX` match `/etc/kista/config.env`.
   - Leave `workers_dev: false` so the Worker is only reachable on your Access-protected custom domain.
   - After Step 4 below, fill in `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` for defense-in-depth JWT verification.
3. Install dependencies, run tests, and deploy:
   ```bash
   npm install
   npm test
   npm run deploy
   ```
   Cloudflare automatically creates the DNS record and TLS certificate for your custom domain.

---

### Step 4 — Protect with Cloudflare Access (Zero Trust)

> **Security best practice**: Create the Cloudflare Access application **before** (or immediately alongside) deploying the Worker so the subdomain is never publicly accessible.

1. Go to **Cloudflare Zero Trust** → **Access** → **Applications** → **Add an application** → **Self-hosted**.
2. Set:
   - **Application name**: `Kista`
   - **Session duration**: `1 month` (`720h`) — recommended for comfortable mobile PWA usage
   - **Application domain**: `kista.example.com`
3. Add an **Allow** policy matching your email address(es) (e.g. **Include → Emails → `you@example.com`**) with your preferred Identity Provider (One-Time PIN email works out of the box with zero external setup).
4. Save the application and copy its **Application Audience (`AUD`) Tag** and your **Team Domain** (`https://<your-team>.cloudflareaccess.com`).
5. Paste both into `worker/wrangler.jsonc`:
   ```jsonc
   "ACCESS_TEAM_DOMAIN": "https://your-team.cloudflareaccess.com",
   "ACCESS_AUD": "your-access-application-aud-tag"
   ```
   Then re-run `npm run deploy`.
6. Verify protection from a terminal:
   ```bash
   curl -sI https://kista.example.com/ | grep -iE '^(HTTP/|location:)'
   # Expected: HTTP/2 302 -> https://your-team.cloudflareaccess.com/cdn-cgi/access/login/...
   ```
7. **Optional — Enable public share links (`/s/*`)**:
   If you want to use Kista's temporary/permanent share links & QR cards (`ENABLE_SHARES: "true"`), create a second Self-hosted Access Application strictly scoped to the `/s/*` subpath:
   - **Application name**: `Kista — Public Shares`
   - **Application domain**: `kista.example.com/s/*`
   - **App Launcher visibility**: `Off`
   - **Policy**: Action = **Bypass**, Include = **Everyone**
   Cloudflare Access evaluates the most specific path first, so `/s/*` is served by Kista's token + signed session grant engine while `/`, `/api/*`, `/api/shares`, and `/raw/*` remain 100% locked behind your primary Access OTP policy. Set `"ENABLE_SHARES": "false"` in `wrangler.jsonc` if you want sharing completely disabled.

---

## Search Query Syntax

Open search anytime with **`⌘K`** / **`Ctrl+K`**, **`/`**, or the mobile **Search** tab:

| Syntax | Behavior | Example |
|---|---|---|
| Multiple words | Logical `AND` across filenames, paths, titles, aliases, headings, tags, and content (accent-insensitive) | `cloudflare backup` |
| `"exact phrase"` | Matches an exact phrase | `"lifecycle rule"` |
| `#tag` or `tag:name` | Filters Markdown files by frontmatter or inline `#tags` | `#kista` |
| `ext:extension` | Filters by file extension | `ext:pdf` |
| `-word` | Excludes matches containing `word` | `invoice -draft` |
| **Regex** checkbox | Evaluates query as a case-insensitive regular expression | `^2026-\d{2}` |
| **In folder** checkbox | Scopes results to the currently open folder | *(toggle)* |
| **Trash** checkbox | Also searches deleted files inside `_trash/` via live R2 scan | *(toggle)* |

---

## PWA & Mobile Usage

Kista is designed to work as an installable Progressive Web App:
- **Android (Chrome/Brave)** / **iOS (Safari)**: open your Kista URL → **Add to Home Screen** / **Install App**.
- **Pin (`★`)** your frequently consulted Markdown cheat-sheets or folders — pins and recent files are stored locally in `localStorage` on your device (never written to the server).
- **Privacy-first Service Worker**: caches only the static UI App Shell (`/`, `/assets/*`, `/icon.svg`, `/manifest.webmanifest`). **Private files (`/raw/*`) and API responses (`/api/*`) are never persisted in browser Cache Storage**, and expired Cloudflare Access sessions redirect cleanly to sign back in.

---

## Configuration Reference

### Sync (`sync/config.env`)

| Variable | Default | Description |
|---|---|---|
| `KISTA_SOURCE_DIR` | *(required)* | Local directory to mirror to R2 |
| `KISTA_R2_REMOTE` | `kista-r2` | Section name in `rclone.conf` |
| `KISTA_R2_BUCKET` | `kista` | Target R2 bucket name |
| `KISTA_RCLONE_CONFIG` | *(empty)* | Optional path to dedicated `rclone.conf` |
| `KISTA_TRASH_PREFIX` | `_trash` | R2 folder prefix for deleted/overwritten files |
| `KISTA_META_PREFIX` | `_kista` | R2 folder prefix for search & wikilink indexes |
| `KISTA_EXCLUDES_FILE` | `/etc/kista/rclone-excludes.txt` | rclone exclude patterns file |
| `KISTA_TRANSFERS` / `KISTA_CHECKERS` | `8` / `16` | rclone concurrency settings |
| `KISTA_WATCH_MODE` | `auto` | `auto` (`inotify` on Linux / `fswatch` on macOS), `inotify`, `fswatch`, or `syncthing` |
| `KISTA_DEBOUNCE_SECONDS` | `45` | Quiet window before triggering sync after a change |
| `KISTA_MAX_WAIT_SECONDS` | `300` | Max wait during continuous edits before forcing sync |
| `KISTA_ENABLE_INDEX` | `1` | Build & upload search/wikilink indexes (`1` or `0`) |
| `KISTA_INDEX_MAX_FILE_BYTES` | `262144` | Max bytes per text/Markdown file indexed for full-text search |

### Worker (`worker/wrangler.jsonc` `vars`)

| Variable | Default | Description |
|---|---|---|
| `SITE_TITLE` | `Kista` | Display title in header and PWA manifest |
| `TRASH_PREFIX` | `_trash` | Must match `KISTA_TRASH_PREFIX` |
| `META_PREFIX` | `_kista` | Must match `KISTA_META_PREFIX` |
| `MAX_ZIP_BYTES` | `536870912` | Max total uncompressed bytes for folder `.zip` (512 MB) |
| `MAX_ZIP_FILES` | `2000` | Max file count for folder `.zip` |
| `ENABLE_SHARES` | `true` | Enable scoped share links & QR cards under `/s/*` (`true` or `false`) |
| `ACCESS_TEAM_DOMAIN` | *(empty)* | Cloudflare Access team URL for in-Worker JWT verification |
| `ACCESS_AUD` | *(empty)* | Cloudflare Access Application `AUD` tag for in-Worker JWT verification |

---

## Scaling Limits & Cost Estimation

### Search Index & Worker Limits

Kista stores its search and wikilinks index as two gzipped JSON files in R2 (`_kista/meta.json.gz` and `_kista/fulltext.json.gz`) and caches them in Worker isolate memory (**128 MB RAM limit**). This avoids maintaining a separate full-text database while keeping warm search latency under 5 ms.

| Dimension | Comfortable Range | Practical Upper Limit | Notes |
|---|---|---|---|
| **Total folder size (GB/TB)** | **Unlimited** | Unlimited | Binary files (photos, PDFs, videos, ebooks) are never read by the indexer — only their path, size, and mtime are stored. |
| **Total file count** (`meta.json.gz`) | Up to **100,000 – 150,000 files** | ~250,000 files | ~20,000 files ≈ 750 KB gzipped (~3 MB in Worker RAM). |
| **Full-text indexed files** (`fulltext.json.gz`) | Up to **~3,000 – 5,000 notes** (~20 MB raw text) | ~35–40 MB raw text | ~450 Markdown/text files (~4 MB raw) ≈ 1.5 MB gzipped (~10 MB in Worker RAM). Tune `KISTA_INDEX_MAX_FILE_BYTES` (default 256 KB) and `KISTA_INDEX_EXTENSIONS` to avoid indexing huge logs or minified bundles. |
| **Streaming folder `.zip`** | Up to **512 MB / 2,000 files** (configurable) | Configurable via `MAX_ZIP_BYTES` / `MAX_ZIP_FILES` | Uses constant ~64 KB RAM via pure streaming Store ZIP + IEEE CRC-32. Large ZIPs require Workers Paid CPU limits. |

> **Free vs Paid Workers CPU note**: Cloudflare Workers Free limits each request to **10 ms of CPU time**. Browsing and file previews run easily on Free, but cold-start decompression of a multi-megabyte search index or CRC-32 streaming of large `.zip` folders can exceed 10 ms — **Workers Paid ($5/month)** is recommended for full-text search and large folder ZIP downloads.

---

### Cost Estimation

Cloudflare Workers does **not** charge for RAM usage (each isolate gets up to 128 MB included; billing is strictly based on requests and active CPU milliseconds, excluding R2 I/O wait time), and Cloudflare R2 has **$0 egress fees**.

| Service | Free Tier (Monthly) | Paid Pricing | Typical Kista Personal Usage |
|---|---|---|---|
| **Cloudflare R2 — Storage** | 10 GB-month | `$0.015 / GB-month` | **10 GB**: `$0.00` · **20 GB**: `~$0.15/mo` · **100 GB**: `~$1.35/mo` |
| **Cloudflare R2 — Class A ops** *(writes, LIST)* | 1 million | `$4.50 / million` | **`$0.00`** (`--fast-list` uses ~1 LIST per 1,000 objects) |
| **Cloudflare R2 — Class B ops** *(GET, HEAD)* | 10 million | `$0.36 / million` | **`$0.00`** for most vaults *(note: incremental `rclone sync` sends 1 `HEAD`/object; for >20k files with frequent edits, keep `KISTA_DEBOUNCE_SECONDS` at 45–120s to stay well under 10M/mo)* |
| **Cloudflare Workers** | 100k req/day (10 ms CPU cap) | `$5/mo` base *(includes 10M req + 30M CPU-ms across your whole account; no RAM billing)* | **`$0/mo`** on Free, or **`$0/mo` incremental** if you already have the `$5/mo` Workers Paid plan |
| **Cloudflare Access (Zero Trust)** | Up to 50 users | — | **`$0.00/mo`** |

**Bottom line**: For a typical **15–20 GB / 20,000-file** personal vault, total recurring cost is **`~$0.15/month`** on R2 (plus the `$5/month` Workers Paid account plan if you don't already have it).

---

## Disaster Recovery & Restoring Files

- **Single file or folder**: Open Kista in any browser, navigate to the file (or open the **Trash** tab for files deleted in the last 30 days), and click **Download** or **Download .zip**.
- **Full restore to a new machine**:
  ```bash
  rclone --config /path/to/rclone.conf copy kista-r2:kista /path/to/restore \
    --exclude "/_trash/**" \
    --exclude "/_kista/**" \
    --fast-list --transfers 8 --progress
  ```

---

## Troubleshooting

- **`Failed to copy: NotImplemented: status code: 501` in `rclone` logs**: You are running an outdated `rclone` (such as Ubuntu 24.04's apt `1.60.1`). Upgrade via `curl -fsS https://rclone.org/install.sh | sudo bash`.
- **`inotifywait` fails with `No space left on device`**: Raise `fs.inotify.max_user_watches` (see Step 2.5).
- **Search says *"live R2 filename scan — index not built yet"***: Wait for `kista-sync.sh` to finish its first run, or run `/usr/local/lib/kista/kista-sync.sh --index-only` to upload `_kista/{meta,fulltext}.json.gz` immediately.
- **Worker returns `401 Unauthorized` after setting `ACCESS_AUD`**: Verify that `ACCESS_TEAM_DOMAIN` has no trailing slash (e.g. `https://myteam.cloudflareaccess.com`) and matches the exact Access application's `AUD` tag.

---

## Development & Testing

```bash
cd worker
npm install
npm run typecheck   # Builds client bundle + runs TypeScript strict check
npm test            # Runs Vitest unit & integration test suite
npm run dev         # Local Wrangler preview (set ACCESS_AUD="" for local testing)
```

---

## License

MIT — see [LICENSE](./LICENSE).
