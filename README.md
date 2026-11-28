# Yuki Tunes

Convert playlist CSVs, direct links, or Spotify/YouTube playlist links into local MP3 files
with **album art** and **metadata**, organized into **Artist/Album** folders. Everything runs
**locally** on your machine, packaged as a native Windows desktop app.

> Yuki Tunes is a fork of **[ZipifyTunes](https://github.com/akhileshthite/zipify-tunes)**,
> originally created by **Akhilesh Thite** under the MIT License. See [Credits](#credits) below.

<div align="left">
    <img src="./demo.png" width="1000" alt="Screenshot of the Yuki Tunes desktop app showing its three tabs (Playlist CSV, Direct Download, Playlist Link to CSV) and MP3 quality picker.">
</div>

## What it does

- **Playlist CSV tab** — upload a CSV (Spotify, Apple Music, YouTube Music, custom exports), and
  for each row: finds it on YouTube, downloads the audio as MP3, verifies the audio actually
  matches the track (via iTunes preview fingerprinting) before accepting it, fetches album art,
  and writes ID3 tags.
- **Direct Download tab** — paste a single YouTube link and get an MP3 back immediately, with
  no search or verification step — just grab exactly what's at that link.
- **Playlist Link → CSV tab** — paste a Spotify or YouTube playlist link and get back a CSV in
  the same format the app already understands; save it locally or start converting it right away.
  (Spotify's public preview widget caps out at the first 50 tracks of a playlist — for longer
  playlists, export with a tool like [chosic.com](https://www.chosic.com/spotify-playlist-exporter/)
  and upload that CSV instead.)
- **Organized output** — every finished track is sorted into `<Main Artist>/<Album>/<Title>.mp3`.
  Featured/collaborating artists (`"50 Cent ft. Chris Brown"`, `"50 Cent, Mobb Deep"`) collapse
  down to the primary artist's folder instead of splintering into one folder per collaboration.
  Tracks with no album info land in `<Artist>/Unknown Album/`.
- **Pause / resume** — pause a running job between tracks and resume it later.
- **Choose where files land** — pick a destination folder and finished tracks are saved straight
  there as they finish, instead of waiting for a ZIP to build. Leave it unset to get the classic
  ZIP-download-in-the-browser behavior.

## How it works

- **Search:** `yt-search` finds the best matching YouTube video for each track
- **Download:** `youtube-dl-exec` (bundled yt-dlp) downloads and converts audio to MP3. The
  server runs `yt-dlp -U` on startup, because YouTube keeps changing how it serves audio and an
  outdated yt-dlp fails every download with `HTTP Error 403: Forbidden`
- **Verification (CSV pipeline only):** fingerprints the downloaded audio and the official
  iTunes 30-second preview with `ffmpeg`'s chromaprint and compares them, retrying the next
  YouTube result on a mismatch instead of silently keeping the wrong song
- **Covers:** iTunes Search API provides square artwork, verified against the track's title and
  artist; if iTunes doesn't have the track, the YouTube thumbnail is centre-cropped instead
- **Tagging:** a bundled `ffmpeg` writes ID3 tags (title, artist, album, year, genre) + cover
- **Packaging:** either streamed straight to your chosen destination folder, or zipped up with
  `archiver` and streamed to the browser to download, depending on whether a destination folder
  is set
- **Disk space:** the ZIP-download path needs about twice the playlist size free; Yuki Tunes
  checks this up front and refuses with a clear message instead of handing back a truncated ZIP

## Install & run (desktop app)

The easiest way: grab the installer from the
**[Releases page](https://github.com/Extortion/yuki-tunes/releases/latest)** — download
`Yuki Tunes Setup x.x.x.exe`, run it, done. FFmpeg and yt-dlp are bundled in, nothing else needs
to be installed. The server starts in the background when you open the app and stops completely
(no orphaned processes) when you close the window.

### Building it yourself

```bash
git clone https://github.com/Extortion/yuki-tunes.git
cd yuki-tunes
npm install

# fetch a full ffmpeg build (with chromaprint support) into bin/ffmpeg.exe before packaging —
# the "essentials" ffmpeg builds do NOT include chromaprint and will break audio verification
npm run dist

# the installer lands in dist/Yuki Tunes Setup x.x.x.exe
```

### Running without packaging (plain Node / any OS)

```bash
npm install
npm start
# then open http://localhost:3000
```

## How to use

1. Pick a tab: **Playlist CSV**, **Direct Download**, or **Playlist Link → CSV**
2. (Optional) choose a destination folder at the top, or leave it on the default ZIP download
3. For the CSV tab: export your playlist as a CSV (e.g. with
   [chosic.com's Spotify exporter](https://www.chosic.com/spotify-playlist-exporter/)) and drop
   it in; for Direct Download, paste a YouTube link; for Playlist Link → CSV, paste a playlist
   link and fetch its track list first
4. Pick your MP3 quality (128 / 192 / 256 / 320 kbps or "Best")
5. Start the conversion and watch the progress bar — pause/resume any time
6. Either your chosen folder fills up with organized MP3s, or your browser downloads a ZIP

## Credits

Yuki Tunes is a fork of **[ZipifyTunes](https://github.com/akhileshthite/zipify-tunes)**,
created by **Akhilesh Thite**, released under the MIT License (see [LICENSE](./LICENSE)). The
original project's CSV-to-MP3 conversion pipeline — CSV parsing, YouTube search/download,
ID3 tagging, and the original web UI — is the foundation everything here is built on.

Added in Yuki Tunes: artist/album-organized output, audio-match verification against iTunes
previews, a native desktop app (Electron) that bundles ffmpeg + yt-dlp with zero external
dependencies, direct-link downloading, playlist-link-to-CSV conversion, pause/resume, and a
configurable save location.

## Disclaimer

<img src="./ipod.jpg" width="260" align="left" alt="A silver iPod Nano 5th gen showing Cover Flow with album artwork for The Chainsmokers on screen.">

This tool is intended only for personal, local use:<br>
- Do not use this project to infringe copyright, redistribute music, or share copyrighted material without permission.<br>
- You are solely responsible for how you use this code and for complying with your local laws and the terms of service of any platforms you access.
