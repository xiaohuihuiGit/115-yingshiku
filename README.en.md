# 115 Media Library (115 影视库助手)

Use your 115 cloud drive as the storage of a media library — no NAS, no Docker, no Emby/Jellyfin plugin. One folder, Node.js 18+, double-click `启动.bat` on Windows.

Search a title → find a torrent → 115 offline download → auto rename → sort into the right library folder. Streaming, posters, subtitles, DLNA casting and an automatic quota guard run on your own Windows machine.

> **2.1.0 (2026-12-12)**: in-app update check/download/verify/install; the mobile player now shows text controls directly and keeps the fullscreen button pinned, so long audio labels no longer push it off-screen; plus concurrency and lock hardening. See [CHANGELOG](CHANGELOG.md).

## What it does

- **Search & grab**: query a resource site, push the torrent to 115 offline download, auto-rename with `Title (Year) S01E02`.
- **Library**: poster wall, dedupe, star / watchlist, continue-watching, per-account progress.
- **Quota guard**: daily batch is auto-cleaned next day; over-limit items move to the 115 recycle bin by oldest-first, starred and subscribed folders are skipped.
- **Subscriptions**: re-check every N hours, only pull the missing episodes into the existing folder.
- **Playback**: web player with subtitle support, speed control, DLNA casting, optional Cloudflare Tunnel / Tailscale for remote access.
- **Multi-user**: local accounts with per-user progress, optional access password.

## Requirements

- Windows 10/11 (macOS / Linux: run `node server.js`)
- Node.js 18 or newer — zero third-party runtime dependencies, no `npm install`
- A 115 account with enough space; a resource-site account for search

## Quick start

1. Download the [latest release](https://github.com/xiaohuihuiGit/115-yingshiku/releases/latest) (always points to the newest Windows zip; all versions under [Releases](https://github.com/xiaohuihuiGit/115-yingshiku/releases)) and extract it to a path without spaces or Chinese characters.
2. Double-click `启动.bat` (keep the console window open).
3. Open `http://127.0.0.1:7788`, sign in to 115 by QR code, set an access password, fill in the resource site.

## Remote access

LAN, Tailscale and Cloudflare Tunnel are documented in [REMOTE.md](REMOTE.md) (Chinese). Bring your own domain — the repo ships placeholders only.

## Notes

- Everything runs locally; runtime data (cookies, accounts, watch history) stays in `data/` and is git-ignored.
- Licensed under MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
- Issues: <https://github.com/xiaohuihuiGit/115-yingshiku/issues> · Discussions: <https://github.com/xiaohuihuiGit/115-yingshiku/discussions>

中文说明见 [README.md](README.md)。
