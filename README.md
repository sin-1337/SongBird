# SongBird

Local music manager, Cloudflare R2 rolling buffer, and Bondage Club background-music DJ bridge. Plays `.mp3` / `.mp4` tracks (and optional YouTube URLs) in BC rooms with **no mod requirements for the audience**.

---

## Prerequisites

- **Node.js 18+** (includes `npm`)
- **Cloudflare R2 bucket** with public read access (required for room DJing; **Local Player** mode works without R2)
- **Userscript manager** in your browser (Tampermonkey or Violentmonkey) for [userscript/songbird.user.js](userscript/songbird.user.js)
- **Optional (YouTube URL support):** `yt-dlp` and `ffmpeg` (either installed system-wide or dropped directly into the `SongBird/` folder)

---

## Quick Setup (All Platforms)

### 1. Install & Start SongBird

Open a terminal in the `SongBird` folder and run:

```bash
npm install
npm start
```

SongBird will start at:

```text
http://127.0.0.1:47821
```

Open that URL in your browser.

### 2. Install the Browser Userscript
You can click the userscript button in the top of songbird to install or update the user script if you have tamper or violentmonkey installed.

or
  
1. Open your browser's userscript manager (Tampermonkey / Violentmonkey).
2. Create a new script and paste the contents of `userscript/songbird.user.js` (or open it directly if your manager supports local file install).
3. Refresh Bondage Club. SongBird will automatically connect when you are in a room.

### 3. Configure Cloudflare R2 (for Room DJing)

1. Click **Settings** in the SongBird web UI.
2. Enter your **Account ID**, **Access Key ID**, **Secret Access Key**, **Bucket Name**, and **Public Bucket URL**.
3. Click **Test R2 Connection**, then **Save Settings**.

*(Make sure your R2 bucket has CORS enabled if your browser/CRABS fetches lyrics/artwork from it.)*

---

## OS-Specific Setup

### Windows

1. **Install Node.js**: Download and install the LTS version from [nodejs.org](https://nodejs.org/).
2. **Start SongBird**:
   - Open Command Prompt or PowerShell inside the `SongBird` folder.
   - Run `npm install` (first time only), then `npm start`.
3. **Optional (YouTube URLs)** — pick either option:
   - **Option A (Drop in folder, easiest):** Download `yt-dlp.exe` and `ffmpeg.exe` and place both directly inside the `SongBird\` folder (or `SongBird\bin\`).
   - **Option B (winget):**
     ```powershell
     winget install yt-dlp.yt-dlp Gyan.FFmpeg
     ```
   - Restart SongBird after adding them.

### macOS

1. **Install Node.js**: Download from [nodejs.org](https://nodejs.org/) or install with Homebrew (`brew install node`).
2. **Start SongBird**:
   - Open Terminal inside the `SongBird` folder.
   - Run `npm install` (first time only), then `npm start`.
3. **Optional (YouTube URLs)** — pick either option:
   - **Option A (Homebrew, easiest):**
     ```bash
     brew install yt-dlp ffmpeg
     ```
   - **Option B (Drop in folder):** Place `yt-dlp` and `ffmpeg` binaries inside `SongBird/` (or `SongBird/bin/`) and mark them executable (`chmod +x yt-dlp ffmpeg`).
   - Restart SongBird after adding them.

### Linux

1. **Install Node.js 18+** using your distro package manager or `nvm`.
2. **Start SongBird**:
   ```bash
   npm install
   npm start
   ```
3. **Optional (YouTube URLs)** — pick either option:
   - **Option A (Package manager / pip):**
     ```bash
     sudo apt install ffmpeg
     python3 -m pip install --user --upgrade yt-dlp
     ```
     *(If YouTube extraction fails on an older distro package, upgrade `yt-dlp` with `pip` so it stays current.)*
   - **Option B (Drop in folder):** Place `yt-dlp` and `ffmpeg` binaries inside `SongBird/` (or `SongBird/bin/`) and run `chmod +x yt-dlp ffmpeg`.
   - Restart SongBird after adding them.

---

## Request List (Requesting Songs to Another DJ)

- Right-click any track in SongBird and choose **Add to Request List**.
- A **Request List** tab appears automatically:
  - Only the first **3** tracks preload to R2 (`req/`); the rest stay on **Standby** until earlier items are removed or finished.
  - Click any track in the Request List to copy its R2 `.mp3`/`.mp4` URL to your clipboard.
  - Enforces a FIFO cap of **50 tracks** / **8 GB**.
  - Finished songs are automatically pruned, and DJing a song yourself to a room clears the Request List automatically.
