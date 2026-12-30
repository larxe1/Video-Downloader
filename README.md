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
   - **HLS streams** (`.m3u8`): click **Download** for your saved preferences (best by default) or **Qualities** to pick a specific resolution.
   - **DASH streams** (`.mpd`): click **Download** or **Qualities** to download unencrypted DASH video and audio tracks.
   - **Buffered MSE streams**: when a player feeds an unencrypted `MediaSource` buffer directly without a standalone `.m3u8` or `.mpd` playlist, click **Download** on the `MSE` item (requires the FFmpeg Companion).
   - If a video does not appear right away, click **Rescan**.

## Download settings and controls

Open **Download settings** at the bottom of the popup. Changes apply to new downloads; changing the simultaneous download limit also updates the current queue. Existing settings are retained.

- **Quality and language:** choose Best or a cap of 720p, 1080p or 2160p. For example, a 1080p cap chooses 720p when only 720p and 2160p are available. When every known quality exceeds your limit, choose one manually. Use a language code such as `ja`, `en` or `fil`, or leave it blank for automatic selection. The quality menu lets you pick a specific available audio track. Fixed direct files keep their original quality, audio and format.
- **Format and location:** MP4 is the default for streams. MKV requires the updated local FFmpeg Companion. A subfolder such as `Videos/Lectures` stays under Downloads; leave it blank for the Downloads root. Save As applies to browser downloads, not files the companion writes directly.
- **Subtitles:** off by default. Select a separate SRT or a switchable embedded track. Supported sources include plain WebVTT/SRT captions, unencrypted on-demand HLS WebVTT and supported plain DASH text tracks. Direct videos with HTML caption tracks use separate files. When embedding is unavailable, the extension offers a separate file or reports a warning without discarding the video. Subtitle requests do not use cookies, and live, protected, binary or unsupported captions may not be available.
- **Queue:** start each video normally. Two downloads run at once by default (configurable from one to four). Additional jobs wait in order. Pausing frees a slot; resuming waits its turn when the queue is full. Clear finished keeps pending and paused jobs. Closing the popup does not stop downloads. Buffered MSE exports depend on a live page and cannot wait for a busy slot.
- **Recovery:** temporary stream failures retry up to three times per request with increasing delays. Pause stops new stream work while in-flight requests may finish. Resume a direct download only if Edge permits it. Final file assembly and MSE export cannot be paused. The queue is session-only: reloading the extension or restarting Edge is not a supported way to pause and resume streams.

After updating the unpacked extension, wait for active downloads to finish, reload it at `edge://extensions` and refresh existing video tabs. If the installed companion points to an older folder, run the installer from the current folder and click **Recheck**.

## Selecting, exporting and organizing videos

- **Batch downloads:** check individual files or playlists, or use **Select all** followed by **Download selected**. Only distinct, visible, eligible videos are added. A changed page or declined duplicate prompt leaves the whole batch unsubmitted. Buffered MSE and protected videos are excluded.
- **Transfer speed:** active jobs display recent transfer speed and estimated time remaining when enough data exists. Segmented video times are approximate. Unknown totals, pauses, stalled transfers and final processing do not get a fabricated ETA.
- **Audio and clips:** use **More** on a direct file, HLS or DASH card. Choose video, MP3 or M4A; optionally enter both clip endpoints in seconds, `MM:SS` or `HH:MM:SS`. Choose **Fast** for a keyframe-based cut or **Precise** to re-encode. These operations require the updated local companion. Direct processing supports publicly accessible media files, without sending login credentials. When a separate audio stream is available, audio-only export can fetch that track alone. Trimming may need the full source and temporary disk space. Clips and audio exports do not include subtitles.
- **Naming:** enter an optional filename in **More** to preview the proposed path. Under **Download settings > Naming, organization & filters**, set a template such as `{title} [{quality}] - {language}` or use `{site}`, `{type}` and `{date}`. Do not include a path in a template. Organize into site, date or type subfolders under the selected Downloads folder. The final name may reflect actual track metadata or a collision suffix.
- **Filters:** set minimum duration or size, hide suspected ads, or hide specific domains. These filters are off by default. **Show hidden** reveals filtered entries without discarding preferences. Unknown size or duration is not treated as zero.
- **History:** opt in under **Naming, organization & filters**. Up to 200 distinct completed file or playlist choices are remembered locally, with a filename, completion time, size, type and a fingerprint for duplicate warnings. No raw media URLs are stored in this history. Changing a source URL or selection can prevent a match. Private tabs do not record this history. Clearing it or turning it off does not delete files. The browser's own downloads list is separate.

Audio clips use precise encoding even when **Fast** is selected, so a preceding video keyframe does not extend the audio excerpt. Full tracks use stream copy when compatible, with an encoding fallback.

## FFmpeg Companion (Recommended for Large Files, Separate Audio, DASH, and MSE)

By default, the extension includes a built-in pure-JS transmuxer that converts standard HLS MPEG-TS streams into **faststart MP4** files (`moov` atom placed before `mdat` with keyframe seeking tables and normalized timestamps) without any external tools.

Installing the local **FFmpeg Companion** unlocks:

- **Lossless FFmpeg faststart MP4 remuxing** (`-c copy -movflags +faststart`) for instant seeking and clean scrubbing in VLC and other media players.
- **Selected audio and video muxing** for HLS streams with separate audio tracks (`#EXT-X-MEDIA:TYPE=AUDIO`) and DASH manifests.
- **MP4 or MKV output** with optional switchable subtitles for compatible HLS and DASH streams.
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
