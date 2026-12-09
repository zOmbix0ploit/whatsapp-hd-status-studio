# StatusHD Studio — WhatsApp HD Status Bot & Web Studio

A production-ready, GitHub-deployable Node.js (ESM) application combining a sleek, mobile-first **Web Dashboard** with a `@whiskeysockets/baileys` WhatsApp bot, `ffmpeg`/`ffprobe`, and `sharp` to prepare and deliver WhatsApp Status photos and videos with **zero quality drop**.

---

## Why StatusHD Studio?

WhatsApp aggressively re-compresses videos over ~16 MB, non-standard H.264 profiles, high-bitrate 4K streams, or oversized photos when uploaded directly to Status. StatusHD Studio pre-encodes media to WhatsApp's exact native ceiling so WhatsApp accepts the file untouched:

- **Videos (`ffmpeg` / `ffprobe`):**
  - `libx264` High Profile (`-profile:v high -level 4.1`), `yuv420p`, 30 fps, keyframe interval 60, AAC 128 kbps audio, `+faststart` atom placement.
  - **1080p HD (Auto-Split 29s):** Automatically splits videos longer than 30s into crisp 29-second Status parts.
  - **720p Single Clip (Up to 60s):** Fits longer clips under 16 MB as a single clip without splitting.
  - **15.5 MB Safety Guard:** Automatically verifies every output part's size and runs a constrained bitrate second pass if a clip exceeds 15.5 MB.
- **Images (`sharp`):**
  - EXIF auto-rotation, `sRGB` color conversion, max `2048px` longest edge (`withoutEnlargement: true`), and `mozjpeg` quality 88.
- **Zero-RAM-Bloat Architecture:**
  - Bounded job concurrency (`MAX_CONCURRENT_JOBS=1` default) for 512 MB–1 GB containers.
  - Disk-streamed uploads (`multer`), disk-streamed WhatsApp downloads (`downloadMediaMessage(..., 'stream')`), and `{ url: filePath }` streaming to Baileys.
  - Automatic cleanup in `finally` blocks + stale `./tmp` purge on startup.

---

## Project Structure

```text
├── Dockerfile
├── .dockerignore
├── .env.example
├── .gitignore
├── package.json
├── public/
│   ├── index.html        # Mobile-first StatusHD Studio UI
│   ├── styles.css        # Obsidian dark-mode glassmorphism theme
│   └── app.js            # Live WebSocket/SSE client, uploader, previews
└── src/
    ├── index.js          # App entrypoint & graceful shutdown
    ├── config.js         # Environment parsing & JID normalization
    ├── server.js         # Express 5 API, auth, uploads, WS/SSE hub
    ├── bot/
    │   ├── client.js     # Resilient Baileys socket + QR/Pairing + reconnect
    │   └── handler.js    # DM media optimizer, !help, !post commands
    ├── media/
    │   ├── pipeline.js   # Shared optimization + delivery orchestrator
    │   ├── videoProcessor.js
    │   └── imageProcessor.js
    └── utils/
        ├── logger.js
        ├── queue.js
        └── tempCleanup.js
```

---

## Local Setup

### Prerequisites
- **Node.js 20+**
- **FFmpeg & FFprobe** installed and available on your system `PATH`
  - **macOS:** `brew install ffmpeg`
  - **Ubuntu/Debian:** `sudo apt-get update && sudo apt-get install -y ffmpeg`
  - **Windows:** `winget install Gyan.FFmpeg` (or `choco install ffmpeg`)

### Run Locally
```bash
git clone <your-repo-url>
cd whatsapp-hd-status-studio
npm install
cp .env.example .env
# Edit .env as needed (e.g., set DASHBOARD_PASSWORD)
npm start
```

Open `http://localhost:3000` in your browser.

> **Tip for Docker / PaaS builds:** After running `npm install` locally, commit `package-lock.json` so Docker builds use deterministic `npm ci --omit=dev`.

---

## Environment Variables (`.env.example`)

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP/WebSocket listening port |
| `DASHBOARD_PASSWORD` | *(empty)* | Enables the Web Studio login modal when set |
| `PHONE_NUMBER` | *(empty)* | Optional digits with country code (e.g. `14155552671`) to auto-request a pairing code when unlinked |
| `OWNER_JID` | *(empty)* | Owner JID or phone digits; defaults to the linked WhatsApp account |
| `MAX_CONCURRENT_JOBS` | `1` | Max simultaneous FFmpeg/Sharp jobs (`1` recommended for 512 MB–1 GB RAM) |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, or `silent` |
| `STATUS_JID_LIST` | *(empty)* | Comma-separated JIDs or phone numbers allowed to view direct `status@broadcast` posts |

---

## Linking WhatsApp (QR Code or Pairing Code)

You do **not** need to inspect cloud container logs to link your account:

1. Deploy or start the app and open your Web Dashboard URL.
2. If WhatsApp is unlinked, the **Link WhatsApp Account** panel appears automatically:
   - **QR Code Tab:** Scan the live QR code rendered right in the browser via **WhatsApp → Settings → Linked Devices → Link a Device**.
   - **Pairing Code Tab:** Enter your phone number with country code (digits only, e.g. `14155552671`), click **Get Code**, and enter the displayed 8-digit code in **WhatsApp → Linked Devices → Link with phone number instead**.
3. Use **Logout / Relink** in the top bar anytime to reset the session and link a different device.

---

## WhatsApp Bot Usage

Send a direct message (1-on-1 chat; groups and `status@broadcast` are ignored) to your linked bot number:

- **Best Quality (Recommended):** Send photos or videos as a **Document** (`📎 → Document`). The bot optimizes the original uncompressed file and replies with `✅ HD Ready (Part X/Y) — Forward to My Status`.
- **Standard Media:** Sending a normal photo/video still runs the optimization pipeline and adds a reminder to use Document mode or the Web Studio for maximum source fidelity.
- **`!help`:** Prints the bot usage guide.
- **`!post` (Owner only):** Caption a media file with `!post`—or reply `!post` to a media message—to optimize and publish directly to `status@broadcast` using `STATUS_JID_LIST`.

---

## GitHub Cloud Deployment Guide

This repository ships with a `Dockerfile` (`node:20-slim` + `ffmpeg`) and a `GET /health` endpoint (`{ status: "ok", whatsappConnected, uptime }`) for zero-config PaaS deployment.

> **Important — Persist `/app/auth_info`:**
> Cloud containers have ephemeral filesystems by default. Mount a persistent volume at **`/app/auth_info`** so your WhatsApp login survives restarts and redeployments.

### 1. Railway
1. Push this repository to GitHub.
2. In Railway, click **New Project → Deploy from GitHub Repo** and select your repo (Railway auto-detects the `Dockerfile`).
3. Open **Variables** and add `DASHBOARD_PASSWORD` (recommended), `MAX_CONCURRENT_JOBS=1`, and optionally `STATUS_JID_LIST` / `OWNER_JID`.
4. Open your service **Settings → Volumes → Add Volume** and set the mount path to `/app/auth_info`.
5. Set **Healthcheck Path** to `/health` and open the generated Railway domain to link WhatsApp via QR/Pairing Code.

### 2. Render
1. Push to GitHub and create a **New Web Service** on Render using the **Docker** runtime.
2. Set **Health Check Path** to `/health`.
3. Under **Disks**, attach a persistent disk mounted at **`/app/auth_info`** (1 GB is plenty).
4. Add environment variables (`DASHBOARD_PASSWORD`, `MAX_CONCURRENT_JOBS=1`, etc.) and deploy.

### 3. Koyeb
1. Create a new **Web Service** from your GitHub repository using the **Docker** builder.
2. Set the exposed port to `3000` (or match `PORT`) and health check path to `/health` (HTTP).
3. Attach a **Persistent Volume** mounted at **`/app/auth_info`**.
4. Configure environment variables (`DASHBOARD_PASSWORD`, `MAX_CONCURRENT_JOBS=1`) and deploy.

### 4. Fly.io
1. Push to GitHub or run `fly launch --no-deploy` in the repo root (select Docker if prompted).
2. Create a 1 GB persistent volume in your region:
   ```bash
   fly volumes create auth_info_data --size 1 --region iad
   ```
3. In `fly.toml`, mount the volume and configure `/health`:
   ```toml
   [mounts]
     source = "auth_info_data"
     destination = "/app/auth_info"

   [[http_service.checks]]
     grace_period = "15s"
     interval = "30s"
     method = "GET"
     path = "/health"
     timeout = "5s"
   ```
4. Set secrets and deploy:
   ```bash
   fly secrets set DASHBOARD_PASSWORD="your-strong-password"
   fly deploy
   ```

### 5. GitHub Codespaces (Run Directly Inside GitHub)
> **Note:** Static **GitHub Pages** cannot run Node.js, FFmpeg, or WhatsApp Baileys. **GitHub Codespaces** provides a free cloud Linux container inside GitHub (60 free hours/month on GitHub Free, pauses when idle).

1. *(Optional)* In your GitHub repo **Settings → Secrets and variables → Codespaces**, add `DASHBOARD_PASSWORD`, `PHONE_NUMBER`, `OWNER_JID`, and `STATUS_JID_LIST`.
2. On your GitHub repository page, click **Code → Codespaces → Create codespace on main**.
3. Wait for `.devcontainer/devcontainer.json` to finish installing `ffmpeg` and npm dependencies.
4. Run `npm start` in the Codespaces terminal and open the forwarded **Port 3000** URL (`https://...-3000.app.github.dev`) — set the port visibility to **Public** or **Private** in the **Ports** tab if opening from your phone.
