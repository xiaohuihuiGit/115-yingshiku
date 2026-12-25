# 115 Media Library (115 影视库助手)

Use your 115 cloud drive as the storage of a media library — no NAS, no Docker, no Emby/Jellyfin plugin. One folder, Node.js 18+, double-click `启动.bat` on Windows.

Search a title → find a torrent → 115 offline download → auto rename → sort into the right library folder. Streaming, posters, subtitles, DLNA casting and an automatic quota guard run on your own Windows machine.

> **3.0.23 (2026-12-25)**: **mobile playback polish** — true edge-to-edge landscape / portrait fullscreen on notched phones: `viewport-fit=cover` plus safe-area-aware controls keep the video filled behind the notch / Dynamic Island while buttons stay clear (desktop layout unchanged). Screen Wake Lock keeps the phone awake while playing (with a hidden muted-video fallback), an optional draggable download bubble appears only for user-initiated downloads with live fill, completion burst and failure state (position saved per account), and daily picks gain 1–30 day retention, failed-pick retries and a not-interested action. AI finder now understands long spoken queries (similar-title seed + exclusions, hard filters), writes completed imports back into the original chat as playable cards, and offline re-downloads no longer get stuck on existing 115 task records. See [CHANGELOG](CHANGELOG.md) and [release notes](docs/release-3.0.23.md).
>
> **3.0.22 (2026-12-25)**: **fixed missing synopses in movie details and episode labels that showed raw filenames.** When Douban's rexxar detail API is rate-limited (HTTP 400 / 401 / 403), `fullMeta()` now cools down for 30 minutes and fetches the synopsis from the Douban mobile page (`m.douban.com/movie/subject/<id>/`); empty synopses are no longer cached. Opening a detail page with an old scraped cache that has a poster/rating but no synopsis automatically looks up Douban by title + year, with a Maoyan short-review fallback. Titles whose episode number is glued to the show name (e.g. `爱的多米诺01.mp4`) are now recognised by both the detail episode list and folder episode sorting as `第1集`, `第2集`…, while four-digit years such as `银翼杀手2049.mp4` are not misread as episode numbers. See [CHANGELOG](CHANGELOG.md) and [release notes](docs/release-3.0.22.md).
>
> **3.0.21 (2026-12-25)**: **AI title finder is now a continuing conversation per account** — every account keeps its own chat history (`历史 N` / `＋ 新对话`, panel labelled "only visible to this account", restore or delete a conversation); missing titles now show **two buttons** on each card: `＋ 加入想看` (watch later queue) and `⚡ 立即入库观看` (find, import and start playing immediately); greetings and weather questions are answered as out-of-scope with example prompts instead of being treated as titles; fixed four-digit year titles such as `2046`, actor + title queries such as `成龙的警察故事` / `周星驰的功夫`, and the six-title `燕双鹰` series (falls back to Baidu Baike "登场作品" when 360 search shows a captcha, then verifies each title on Douban). Also **redesigned desktop / mobile toast notifications** (bottom-right cards on desktop, above the bottom nav on mobile, coloured status bar + icon + close button, sticky in-progress toast with spinner and indeterminate progress bar); **watch history now records after 2 seconds** and flushes on pause / exit / page hide; **favorites, notifications, stats and front-end caches are isolated per account**; failed downloads clean up their leftover 115 cloud folders, and archive queues keep waiting on 115 rate limits instead of reporting failure. See [CHANGELOG](CHANGELOG.md) and [release notes](docs/release-3.0.21.md).
>
> **3.0.20 (2026-12-25)**: fixed multi-audio-track 115 videos showing only one track; added burned-in subtitle detection so external subtitles are not auto-loaded over hardcoded ones; AI title finder became a direct-play entry (play local hits, add missing titles to the watchlist); the header Tools menu was removed and `✦ AI 找片` / `📺 电视台` became direct buttons; watchlist requests skip admin approval; 115 account verification errors pause the subtitle queue.

## What it does

- **Search & grab**: query a resource site, push the torrent to 115 offline download, auto-rename with `Title (Year) S01E02`; the conversational AI finder searches only for titles your library can play directly — local hits start playback in one click; missing titles offer both `加入想看` (watch later) and `立即入库观看` (find, import and play right away). Chat history is kept per account.
- **Library**: poster wall, dedupe, star / watchlist, continue-watching, per-account progress; missing synopses are backfilled from Douban's mobile page and episode numbers glued to a title are displayed as `第1集`, `第2集`…
- **Quota guard**: daily batch is auto-cleaned next day; over-limit items move to the 115 recycle bin by oldest-first, starred and subscribed folders are skipped.
- **Subscriptions & watchlist**: re-check every N hours, only pull the missing episodes into the existing folder; watchlist requests enter the daily recommendation queue without admin approval.
- **Playback**: web player with multi-audio-track switching, burned-in subtitle detection (no duplicate subtitles), manual external subtitle override, speed control, DLNA casting, optional Cloudflare Tunnel / Tailscale for remote access.
- **Multi-user**: local accounts with per-user progress, favorites, notifications, stats and AI chat history, optional access password.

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
