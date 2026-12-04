# Jellyfin LiveTrickplay

On-demand, progressive timeline scrubbing previews for Jellyfin 12.x, intended primarily for use with the **[Gelato](https://github.com/lostb1t/Gelato)** plugin (as well as other remote, debrid, `.strm`, and multi-version libraries) where library-wide Trickplay scanning is slow or risks CDN/API rate limits.

Instead of scanning your library in the background and waiting for full 10x10 sprite sheets to finish, LiveTrickplay extracts thumbnails only when someone starts watching and serves each frame as soon as it hits disk.

## Features

- **Playback-triggered only:** Hooks `PlaybackStart` and never runs background library scans.
- **Live progressive previews:** Frames appear on the seekbar as `ffmpeg` generates them, without reloading the player.
- **Resume-aware generation:** Resuming mid-episode generates frames from your current timestamp forward first, then backfills the beginning.
- **Shared per-item cache:** Keys previews by Jellyfin `ItemId` (one set of thumbnails per movie or episode across all media versions) with automatic LRU eviction.
- **Custom cache directory:** Store thumbnails on a secondary data drive to keep SSD usage low (~2 MB per 1-hour).
- **Adaptive Remux speed boost:**
  - Standard files (< 20 GB): single sequential `ffmpeg` `-skip_frame nokey` pass (one HTTP connection, minimal CDN load).
  - Large 4K Remuxes (>= 20 GB): sparse HTTP byte-range `-ss` seeking with a configurable worker cap (default 3) to avoid pulling the entire file.
- **Early-stop cancellation:** Cancels unfinished jobs after a grace period if playback stops early.
- **Automatic UI injection:** Registers its seekbar preview script automatically with the [Jellyfin JavaScript Injector](https://github.com/n00bcodr/Jellyfin-JavaScript-Injector) plugin. Works in both Jellyfin Web and Jellyfin Desktop (`mpv`).
- **Hardware decode with fallback:** Uses VAAPI when available on Intel/AMD hosts and falls back to software decode automatically if hardware init fails.

## Requirements

- **Jellyfin Server 12.4+** (`.NET 10`)
- **[JavaScript Injector](https://github.com/n00bcodr/Jellyfin-JavaScript-Injector)** plugin (for automatic seekbar preview injection into Jellyfin Web and Jellyfin Desktop)

## Installation

### 1. Install Required Dependency

LiveTrickplay requires the **[Jellyfin JavaScript Injector](https://github.com/n00bcodr/Jellyfin-JavaScript-Injector)** plugin to render seekbar previews in Jellyfin Web and Jellyfin Desktop.

1. In Jellyfin, go to **Dashboard** > **Plugins** > **Catalog** > **⚙️** (Repositories).
2. Click **+** and add the JavaScript Injector repository:
   ```text
   https://raw.githubusercontent.com/n00bcodr/jellyfin-plugins/main/manifest.json
   ```
3. Go to **Catalog**, install **JavaScript Injector**, and restart Jellyfin.

### 2. Install LiveTrickplay (Plugin Catalog)

1. In Jellyfin, go to **Dashboard** > **Plugins** > **Catalog** > **⚙️** (Repositories).
2. Click **+**, give it a name (e.g. `LiveTrickplay`), and set **Repository URL** to:
   ```text
   https://raw.githubusercontent.com/eppuku/jellyfin-livetrickplay/main/manifest.json
   ```
3. Click **Save**.
4. Go to the **Catalog** tab, find **LiveTrickplay**, and click **Install**.
5. **Restart** your Jellyfin server.
6. Open **Dashboard** > **Plugins** > **LiveTrickplay** to configure your cache directory and settings, then refresh your browser (or restart Jellyfin Desktop).

### Manual Install (Alternative)

1. Download `Jellyfin.Plugin.LiveTrickplay.dll` from [Releases](https://github.com/eppuku/jellyfin-livetrickplay/releases) (or build from source below).
2. Copy the DLL into your Jellyfin plugins directory:
   ```bash
   mkdir -p /path/to/jellyfin/config/plugins/LiveTrickplay
   cp Jellyfin.Plugin.LiveTrickplay.dll /path/to/jellyfin/config/plugins/LiveTrickplay/
   ```
3. Restart Jellyfin and refresh your browser.

## Configuration

All options are available under **Dashboard -> Plugins -> LiveTrickplay**:

| Setting | Default | Description |
|---|---|---|
| `EnableOnPlaybackStart` | `true` | Automatically start generating previews when playback begins. |
| `CacheDirectory` | *(Jellyfin CachePath)* | Optional custom folder for cached frames (e.g. `/Media/.livetrickplay-cache`). |
| `MaxCacheSizeMB` | `2048` | Maximum cache size in MB before oldest-accessed items are evicted. |
| `IntervalSeconds` | `10` | Seconds between extracted thumbnails. |
| `ThumbnailWidth` | `320` | Thumbnail width in pixels (height scales automatically). |
| `JpegQuality` | `7` | FFmpeg MJPEG quality (`2` = highest, `15` = smallest; `7` is ~5-8 KB/frame). |
| `RemuxSeekThresholdGB` | `20` | Files at or above this size use sparse byte-range seeking instead of sequential reading. |
| `RemuxSeekConcurrency` | `3` | Parallel seek workers for large Remuxes. |
| `HardwareAcceleration` | `Auto` | `Auto`, `Vaapi`, `Qsv`, `Nvenc`, or `None`. |
| `CancelGraceSeconds` | `15` | Seconds to wait after playback stops before cancelling an unfinished job. |

## API Endpoints

- `GET /LiveTrickplay/{itemId}/Info` (authenticated): returns generation status, interval, frame counts, and active mode.
- `POST /LiveTrickplay/{itemId}/Start?mediaSourceId=...&positionSeconds=...` (authenticated): ensures generation is running for an item (deduplicated per `itemId`).
- `GET /LiveTrickplay/{itemId}/Frame/{index}.jpg`: returns the generated JPEG frame (`200 OK`) or `404 Not Found` if not yet generated.

## Building from Source

Requires the **.NET 10 SDK**.

```bash
dotnet build Jellyfin.Plugin.LiveTrickplay.csproj -c Release
```

The compiled plugin DLL is written to:

```text
bin/Release/net10.0/Jellyfin.Plugin.LiveTrickplay.dll
```

## AI Disclosure

This plugin (C# backend, frontend JavaScript, and documentation) was written with the assistance of an AI/LLM coding agent and tested live against a Jellyfin 12.4 server with Gelato. Review the source before deploying in production.

## License

MIT — see [LICENSE](LICENSE).
