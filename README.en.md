# 115 Media Library (115 影视库助手)

Use your 115 cloud drive as the storage of a media library — no NAS, no Docker, no Emby/Jellyfin plugin. One folder, Node.js 18+, double-click `启动.bat` on Windows.

Search a title → find a torrent → 115 offline download → auto rename → sort into the right library folder. Streaming, posters, subtitles, DLNA casting and an automatic quota guard run on your own Windows machine.

> **3.0.20 (2026-12-25)**: fixed multi-audio-track 115 videos showing only one track with no audio switcher (English / Mandarin / other tracks are now listed); added burned-in subtitle detection so external subtitles are no longer auto-loaded over hardcoded subtitles (manual toggle still available); **AI title finder is now a direct-play entry for your library** — if the title is in your library you get a `▶ Play` button and start playback immediately; if not, you see a Douban info card with `加入想看` (watch later) for the daily recommendation queue to find automatically (no web magnet lists, no jump to 115 download page); the header **Tools menu is removed** and `✦ AI 找片` / `📺 电视台` are now direct buttons (`AI` / `电视` on mobile), with a flexible full-width desktop search box and a scrollable mobile AI chat whose input bar stays pinned at the bottom; watchlist requests skip admin approval; 115 account verification errors pause the subtitle queue instead of retrying endlessly. See [CHANGELOG](CHANGELOG.md) and [release notes](docs/release-3.0.20.md).

## What it does

- **Search & grab**: query a resource site, push the torrent to 115 offline download, auto-rename with `Title (Year) S01E02`; the conversational AI finder searches only for titles your library can play directly — local hits start playback in one click, missing titles can be added to the watchlist for automatic discovery.
- **Library**: poster wall, dedupe, star / watchlist, continue-watching, per-account progress.
- **Quota guard**: daily batch is auto-cleaned next day; over-limit items move to the 115 recycle bin by oldest-first, starred and subscribed folders are skipped.
- **Subscriptions & watchlist**: re-check every N hours, only pull the missing episodes into the existing folder; watchlist requests enter the daily recommendation queue without admin approval.
- **Playback**: web player with multi-audio-track switching, burned-in subtitle detection (no duplicate subtitles), manual external subtitle override, speed control, DLNA casting, optional Cloudflare Tunnel / Tailscale for remote access.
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
