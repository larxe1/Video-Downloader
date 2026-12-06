# Free Video Downloader (Microsoft Edge Extension)

A free, local Microsoft Edge extension (Manifest V3) that detects videos playing or loading on your current tab and saves them to your `Downloads` folder with no subscriptions, no paywalls, and no watermarks.

## How to Load It in Microsoft Edge

1. Open Microsoft Edge and go to `edge://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked**, select this folder (`D:\Code\Video Downloader`), and click **Select Folder**.
4. Pin **Free Video Downloader** to your toolbar from the Extensions menu.

## How to Use It

1. Open any webpage with a video and press **Play** for a couple of seconds.
2. The extension icon badge shows the number of detected videos or streams on that tab.
3. Click the **Free Video Downloader** icon:
   - **Direct files** (`.mp4`, `.webm`, `.mov`, `.mkv`, etc.): click **Download** to save immediately.
   - **HLS streams** (`.m3u8`): click **Download** for the highest quality or **Qualities** to pick a specific resolution.
   - **DASH streams** (`.mpd`): click **Download** or **Qualities** to download unencrypted DASH video and audio tracks.
   - **Buffered MSE streams**: when a player feeds an unencrypted `MediaSource` buffer directly without a standalone `.m3u8` or `.mpd` playlist, click **Download** on the `MSE` item (requires the FFmpeg Companion).
   - If a video does not appear right away, click **Rescan**.

## FFmpeg Companion (Recommended for Large Files, Dual-Audio, DASH, and MSE)

By default, the extension includes a built-in pure-JS transmuxer that converts standard HLS MPEG-TS streams into **faststart MP4** files (`moov` atom placed before `mdat` with keyframe seeking tables and normalized timestamps) without any external tools.

Installing the local **FFmpeg Companion** unlocks:

- **Lossless FFmpeg faststart MP4 remuxing** (`-c copy -movflags +faststart`) for instant seeking and clean scrubbing in VLC and other media players.
- **Automatic dual-audio + video muxing** for HLS streams with separate audio tracks (`#EXT-X-MEDIA:TYPE=AUDIO`) and DASH manifests.
- **Streaming disk writes** for large 1-4+ GB downloads without hitting browser memory limits.
- **Buffered MSE stream export** directly from the page into a faststart MP4 file.

### One-Click Companion Installer (Windows)

1. Open the extension popup and click **Copy setup cmd** in the FFmpeg Companion banner (or copy your extension ID from `edge://extensions`).
2. Run the installer from this folder in Command Prompt or PowerShell:

   ```bat
   native-host\install-companion.bat -ExtensionId <YOUR_EXTENSION_ID>
   ```

   You can also double-click `native-host\install-companion.bat` directly to install FFmpeg into `native-host\bin\` and register the Native Messaging host for Microsoft Edge (and Chrome).
3. Click **Recheck** in the popup banner to verify that FFmpeg Companion is connected.

## Video Thumbnails and Request Header Forwarding

- Each detected video card displays a thumbnail preview when available (using the video's poster image, a captured video frame, or the page's preview image).
- The extension forwards the active page's `Referer` and `Origin` headers strictly for extension-initiated probes and downloads so CDN-protected streams do not fail with HTTP 403 errors.

## Reloading After Updates (Dev Workflow)

When you edit extension files, reload the extension in Edge using either option:

### Option 1: Automatic Reload While Editing

1. Double-click `scripts/start-auto-reload.bat` (or run `npm run dev:reload` in a terminal) and leave that window open while editing.
2. Keep **Auto-reload on local file changes (dev watcher)** checked under **Download settings** in the popup.

### Option 2: One-Click Reload Button in the Popup

Click the circular **Reload extension** button in the top-right header of the popup to reload the extension immediately.

## Supported Streams and DRM Limits

- **Supported:** Direct video files (`.mp4`, `.webm`, `.mov`, `.mkv`), HTML5 `<video>` elements, unencrypted HLS streams (`.m3u8`, including `AES-128` encrypted segments and byte-range/discontinuity playlists), unencrypted DASH streams (`.mpd`), and unencrypted MSE streams (with FFmpeg Companion).
- **Not supported (DRM limits):** Videos protected by true hardware or EME DRM (such as Widevine, PlayReady, FairPlay, CENC `ContentProtection`, or `SAMPLE-AES` without an unencrypted fallback) cannot be decrypted or downloaded.
