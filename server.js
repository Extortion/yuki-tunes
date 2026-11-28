const express = require('express')
const multer = require('multer')
const fs = require('fs')
const csv = require('csv-parser')
const yts = require('yt-search')
const archiver = require('archiver')
const youtubedl = require('youtube-dl-exec')
const path = require('path')
const { spawn } = require('child_process')

const app = express()

// Use the ffmpeg binary bundled in bin/ (so the packaged desktop app needs
// nothing installed on the user's machine); fall back to whatever "ffmpeg"
// resolves to on PATH for local/dev use on other platforms or if the
// bundled binary is missing.
const BUNDLED_FFMPEG = path.join(__dirname, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const FFMPEG_PATH = fs.existsSync(BUNDLED_FFMPEG) ? BUNDLED_FFMPEG : 'ffmpeg'

// Where uploads/ and the per-job mp3s_* temp folders live. When running
// standalone (`node server.js`) this is just the project folder, same as
// before. The Electron desktop build points this at a writable per-user
// data folder instead, since the installed app's own directory usually
// isn't writable (e.g. Program Files) — and keeps it separate from where
// the static UI assets are served from (see express.static below).
const WORK_DIR = process.env.YUKI_WORK_DIR || '.'
if (WORK_DIR !== '.') fs.mkdirSync(WORK_DIR, { recursive: true })

const upload = multer({ dest: path.join(WORK_DIR, 'uploads/') })

// Track every spawned ffmpeg/yt-dlp child process so the app (packaged as
// an Electron desktop app) can kill them all on quit instead of leaving
// orphaned processes running in the background after the window closes.
const activeChildren = new Set()
function trackChild (child) {
  activeChildren.add(child)
  child.once('exit', () => activeChildren.delete(child))
  child.once('error', () => activeChildren.delete(child))
  return child
}
function killAllChildren () {
  for (const child of activeChildren) {
    try { child.kill('SIGKILL') } catch (err) { /* already gone */ }
  }
  activeChildren.clear()
}

// serve index.html + assets from this file's own directory — independent
// of WORK_DIR / cwd, so it works the same whether run standalone or packaged
app.use(express.static(__dirname))
app.use(express.json())

// In-memory jobs (single-user / local use). The upload request returns a job
// id straight away; the page polls it and, once the tracks are ready, the
// browser fetches /download/<id> as a normal file download.
const jobs = new Map()

// a finished job that is never downloaded shouldn't hold its MP3s forever
const JOB_TTL_MS = 30 * 60 * 1000

// leftovers from a crashed or killed run
for (const entry of fs.readdirSync(WORK_DIR)) {
  if (/^mp3s_\d+$/.test(entry)) {
    fs.rmSync(path.join(WORK_DIR, entry), { recursive: true, force: true })
  }
}

// YouTube keeps changing how it serves audio, so a yt-dlp binary that is a few
// months old starts failing every download with "HTTP Error 403: Forbidden".
// Self-update the bundled binary on boot; downloads wait for this to settle so
// we never swap the binary out from under a running download.
const ytDlpPath = youtubedl.constants.YOUTUBE_DL_PATH

function updateYtDlp () {
  return new Promise((resolve) => {
    const proc = trackChild(spawn(ytDlpPath, ['-U']))
    let out = ''

    proc.stdout.on('data', (d) => (out += d.toString()))
    proc.stderr.on('data', (d) => (out += d.toString()))

    // don't let a hanging network call block the server forever
    const timer = setTimeout(() => proc.kill(), 60_000)

    proc.on('close', () => {
      clearTimeout(timer)
      const summary = out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^(Latest version|Updated yt-dlp|yt-dlp is up to date)/.test(l))
      console.log(summary.length ? summary.join('\n') : 'yt-dlp update check done')
      resolve()
    })

    proc.on('error', (err) => {
      clearTimeout(timer)
      console.log('Could not update yt-dlp, using the bundled version:', err.message)
      resolve()
    })
  })
}

const ytDlpReady = updateYtDlp()

// normalize user-entered quality (e.g. "128" -> "128K", "best" -> "0")
function normalizeQuality (q) {
  if (!q) return '0' // default: best VBR
  q = String(q).trim().toLowerCase()

  if (q === 'best' || q === '0') return '0' // yt-dlp: 0 = best VBR
  if (/^\d+$/.test(q)) return q + 'K' // "128" -> "128K"
  if (/^\d+k$/.test(q)) return q.toUpperCase() // "128k" -> "128K"

  return '0'
}

// turn song title into a safe filename WITH SPACES (no slashes etc)
function makeFileBaseFromTitle (title) {
  return String(title)
    .replace(/[\/\\?%*:|"<>]/g, ' ') // remove path-unsafe chars
    .replace(/\s+/g, ' ') // collapse multiple spaces
    .trim()
}

// Collapse a multi-artist credit down to just the primary artist, e.g.
// "50 Cent ft. Chris Brown" or "50 Cent, Mobb Deep" both become "50 Cent" —
// keeps the folder tree from splintering into one folder per collaboration
// instead of one per actual artist. Only splits on clear "this is a
// collaborator" separators (comma/feat./ft./featuring) — deliberately NOT
// "&"/"x"/"+" since those are often genuinely part of a band's name
// (Florence + the Machine, Earth, Wind & Fire, Simon & Garfunkel).
function getMainArtist (artist) {
  const first = String(artist || '')
    .split(/\s*,\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i)[0]
  return first.trim()
}

// turn a name into a safe folder name WITH SPACES (no slashes etc), also
// trimming the trailing dots/spaces Windows folders can't end with; an
// empty/unusable result falls back to the given default folder name.
function makeSafeFolderName (name, fallback) {
  const cleaned = String(name || '')
    .replace(/[\/\\?%*:|"<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  return cleaned || fallback
}

function makeArtistFolderName (artist) {
  return makeSafeFolderName(getMainArtist(artist), 'Various Artists')
}

function makeAlbumFolderName (album) {
  return makeSafeFolderName(album, 'Unknown Album')
}

// move the finished MP3 to "<title>.mp3", adding " (2)", " (3)"… on collisions
async function renameToUniqueTitle (mp3Path, tempFolder, fileBase) {
  let candidate = path.join(tempFolder, `${fileBase}.mp3`)
  let n = 2

  while (fs.existsSync(candidate)) {
    candidate = path.join(tempFolder, `${fileBase} (${n}).mp3`)
    n++
  }

  await fs.promises.rename(mp3Path, candidate)
  return candidate
}

// Move a finished track straight into the user's chosen destination folder
// instead of collecting it in the temp folder for a ZIP, organized as
// <Main Artist>/<Album>/<Title>.mp3 (or <Main Artist>/Unknown Album/... if
// the track has no album). Collision-safe the same way renameToUniqueTitle
// is, since re-running into the same folder over time is expected.
async function saveTrackToDestDir (destDir, finalPath, artist, album) {
  const dir = path.join(destDir, makeArtistFolderName(artist), makeAlbumFolderName(album))
  await fs.promises.mkdir(dir, { recursive: true })

  const ext = path.extname(finalPath)
  const base = path.basename(finalPath, ext)
  let candidate = path.join(dir, `${base}${ext}`)
  let n = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${n})${ext}`)
    n++
  }

  await fs.promises.rename(finalPath, candidate)
  return candidate
}

// short, human-readable reason for the failure list we send back to the browser
function describeRowFailure (row, err) {
  const label = Object.values(row).slice(0, 2).join(' ').trim() || 'Unknown track'
  const raw = String(err.stderr || err.message || err)
  const reason =
    raw
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('ERROR:')) || raw.split('\n')[0]

  return `${label} — ${reason.replace(/^ERROR:\s*/, '')}`
}

function formatBytes (bytes) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + ' GB'
  return Math.round(bytes / 1024 ** 2) + ' MB'
}

async function freeSpace (dir) {
  const { bavail, bsize } = await fs.promises.statfs(dir)
  return bavail * bsize
}

// rough guess used before anything is downloaded: MP3s land around 5-10 MB
const ESTIMATED_BYTES_PER_TRACK = 10 * 1024 * 1024

// A run needs two copies of the audio on the same disk: the temp MP3s and the
// ZIP the browser saves. (The browser streams the ZIP straight to disk, so it
// doesn't need a third, buffered copy.)
const PEAK_COPIES = 2

// strip case and separators so "Album Date", "album_date" and "albumdate"
// all collapse to the same key (also drops any BOM left on the first header).
// Also drop a trailing "(s)" plural marker — Exportify (the most common
// Spotify-playlist-to-CSV tool) and similar exporters name their columns
// "Artist Name(s)", "Album Artist Name(s)", "Artist URI(s)", etc. Without
// this, "Artist Name(s)" normalized to "artistnames", which never matched
// the "Artist Name" candidate, so every row's artist came back empty, every
// row got skipped as "no title/artist", and the whole job failed with
// "No songs could be downloaded" — i.e. the exact empty-zip/skipped-job bug.
function normalizeKey (key) {
  return String(key)
    .toLowerCase()
    .replace(/\(s\)/g, '')
    .replace(/[^a-z0-9]/g, '')
}

// helper: get first non-empty field from a list of possible column names
function getField (row, candidates) {
  const byKey = new Map()
  for (const key of Object.keys(row)) {
    const normalized = normalizeKey(key)
    if (!byKey.has(normalized)) byKey.set(normalized, row[key])
  }

  for (const candidate of candidates) {
    const raw = byKey.get(normalizeKey(candidate))
    if (raw != null) {
      const val = String(raw).trim()
      if (val) return val
    }
  }
  return ''
}

// helper: derive year from multiple possible fields
function getYear (row) {
  // direct year-ish fields
  const directYearRaw = getField(row, [
    'year',
    'Year',
    'release_year',
    'Release Year',
    'ReleaseYear',
    'published_year',
    'Published Year'
  ])

  if (directYearRaw) {
    const m = String(directYearRaw).match(/\d{4}/)
    if (m) return m[0]
  }

  // album / release date style fields
  const albumDateRaw = getField(row, [
    'albumdate',
    'AlbumDate',
    'album_date',
    'album date',
    'album_release_date',
    'Album Release Date',
    'release_date',
    'Release Date',
    'released_at',
    'Released At',
    'date',
    'Date'
  ])

  if (albumDateRaw) {
    const m = String(albumDateRaw).match(/\d{4}/)
    if (m) return m[0]
  }

  return ''
}

// helper: get genre from multiple possible fields
function getGenre (row) {
  return getField(row, [
    'genre',
    'Genre',
    'genres',
    'Genres',
    'style',
    'Style',
    'mood',
    'Mood'
  ])
}

// Some playlist exports — especially tools that dump a YouTube playlist
// straight to CSV — have no separate artist column at all: the raw video
// title ends up in the title/track-name field as "Artist - Song Name" with
// the artist column left blank. Recovering it from that pattern (instead of
// just skipping the row for "no artist") is the difference between a whole
// large playlist failing outright and most of it actually downloading.
function splitTitleIntoArtistAndTitle (raw) {
  const m = String(raw).match(/^(.+?)\s*[-–—]\s*(.+)$/)
  if (!m) return null
  const artist = m[1].trim()
  const title = m[2].trim()
  if (!artist || !title) return null
  return { artist, title }
}

// strip the "marketing" tags YouTube video titles carry that don't belong
// in a clean filename or ID3 title, e.g. "(Official Video)",
// "[Official Music Video]", "(Lyrics)", or a trailing bare "Lyrics"
function cleanVideoTitleTags (title) {
  return String(title)
    .replace(/[([]\s*official\s*(music\s*)?(video|audio)\s*[)\]]/gi, '')
    .replace(/[([]\s*lyrics?(\s*video)?\s*[)\]]/gi, '')
    .replace(/\s+lyrics?\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// 1) Download MP3 audio only (no metadata, no thumbnail)
function downloadMP3 (url, outputTemplate, userQuality) {
  const audioQuality = normalizeQuality(userQuality)

  return youtubedl(url, {
    extractAudio: true, // -x / --extract-audio
    audioFormat: 'mp3', // --audio-format mp3
    audioQuality, // --audio-quality (0-10 or "128K" etc)
    noPlaylist: true, // --no-playlist
    output: outputTemplate, // -o "<folder>/<file>.%(ext)s"
    // yt-dlp shells out to ffmpeg itself for the actual audio extraction —
    // point it at our bundled copy so it doesn't need one on the system PATH
    ffmpegLocation: FFMPEG_PATH
    // NOTE: no embedThumbnail / addMetadata here
  })
}

// loose text comparison for matching search results: lowercase, drop
// bracketed qualifiers like "(From "Delhi-6")" or "[2013 Remaster]",
// drop "feat. …", and collapse everything else to single spaces
function looseText (s) {
  return String(s)
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\b(feat|ft)\.?\s.*$/, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

// "Pritam,KK,Sayeed Quadri" -> ["pritam", "kk", "sayeed quadri"]
function splitArtists (artist) {
  return String(artist)
    .split(/[,;&/]|\s+(?:feat|ft)\.?\s+/i)
    .map(looseText)
    .filter(Boolean)
}

// Does this iTunes result actually look like our track? Loose queries return
// plausible-looking wrong songs, and a wrong cover is worse than no cover.
function itunesResultMatches (result, title, artists, album) {
  const wantTitle = looseText(title)
  const gotTitle = looseText(result.trackName || '')
  if (!wantTitle || !gotTitle) return false

  const titleOk = gotTitle.includes(wantTitle) || wantTitle.includes(gotTitle)
  if (!titleOk) return false

  const gotArtist = looseText(result.artistName || '')
  const artistOk = artists.some((a) => gotArtist.includes(a))

  const wantAlbum = looseText(album)
  const gotAlbum = looseText(result.collectionName || '')
  const albumOk = Boolean(wantAlbum) && gotAlbum.includes(wantAlbum)

  return artistOk || albumOk
}

async function searchItunes (term) {
  const url =
    'https://itunes.apple.com/search?term=' +
    encodeURIComponent(term) +
    '&entity=song&limit=5'
  const res = await fetch(url)
  if (!res.ok) return []
  const json = await res.json()
  return json.results || []
}

async function downloadTo (url, filePath) {
  const res = await fetch(url)
  if (!res.ok) return false
  const buffer = Buffer.from(await res.arrayBuffer())
  await fs.promises.writeFile(filePath, buffer)
  return true
}

// centre-crop an image to a square and resize to 600x600
function squareCrop (inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    const ff = trackChild(spawn(FFMPEG_PATH, [
      '-y',
      '-v', 'error',
      '-i', inputPath,
      '-vf', 'crop=min(iw\\,ih):min(iw\\,ih),scale=600:600',
      outputPath
    ]))
    ff.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error('ffmpeg crop exited ' + code))
    )
    ff.on('error', reject)
  })
}

// 2) Find the iTunes entry for this track, if any — used both for verified
// album art and (new) for audio verification via its 30s preview clip.
async function findItunesMatch ({ title, artist, album }) {
  const artists = splitArtists(artist)
  const terms = [
    `${title} ${artists[0] || ''}`.trim(),
    album ? `${title} ${album}` : null,
    title
  ].filter(Boolean)

  try {
    for (const term of terms) {
      const results = await searchItunes(term)
      const hit = results.find((r) => itunesResultMatches(r, title, artists, album))
      if (hit) return hit
    }
    return null
  } catch (err) {
    // iTunes is a nice-to-have (cover art + audio verification), not a
    // requirement — a network blip here must not fail the whole track
    console.log('iTunes lookup failed (continuing unverified):', err.message || err)
    return null
  }
}

// Download+crop whichever of the given candidate thumbnail URLs works
// first. Shared by fetchAlbumArt (YouTube-search fallback) and the direct
// downloader (its only source of cover art, since it skips iTunes entirely).
async function fetchThumbnailCover (thumbUrls, tempFolder, fileBase) {
  const coverPath = `${tempFolder}/${fileBase}_cover.jpg`
  const rawPath = `${tempFolder}/${fileBase}_thumb.jpg`

  for (const url of thumbUrls.filter(Boolean)) {
    if (!(await downloadTo(url, rawPath))) continue
    await squareCrop(rawPath, coverPath)
    await fs.promises.rm(rawPath, { force: true })
    return coverPath
  }
  return null
}

async function fetchAlbumArt (itunesHit, video, tempFolder, fileBase) {
  // Fetch square album art: the verified iTunes hit's artwork if we have
  // one, otherwise the YouTube thumbnail (centre-cropped) as a fallback.
  const coverPath = `${tempFolder}/${fileBase}_cover.jpg`

  try {
    if (itunesHit && itunesHit.artworkUrl100) {
      // artworkUrl100 is 100x100; the same path serves larger squares
      const artUrl = itunesHit.artworkUrl100.replace(/100x100bb\.jpg$/, '600x600bb.jpg')
      if (await downloadTo(artUrl, coverPath)) return coverPath
    }

    if (!video) return null

    return await fetchThumbnailCover(
      [
        `https://i.ytimg.com/vi/${video.videoId}/maxresdefault.jpg`,
        video.image,
        video.thumbnail
      ],
      tempFolder,
      fileBase
    )
  } catch (err) {
    console.log('Error fetching album art:', err.message || err)
    return null
  }
}

// ---- Audio verification -------------------------------------------------
// yt-search's top hit can be a wrong video with a similar title (a cover, a
// reaction, a sped-up edit, a completely unrelated upload). Rather than find
// that out by ear after the ZIP ships, fingerprint the downloaded audio with
// ffmpeg's built-in chromaprint muxer and compare it against the official
// iTunes 30-second preview of the same track — a real, independently-sourced
// reference clip we already have access to via the iTunes Search API.

// Pull a chromaprint fingerprint (array of 32-bit ints, ~1 per 128ms) out of
// an audio file. `maxSeconds` caps how much of a long file we bother reading.
function fingerprintAudio (filePath, maxSeconds) {
  return new Promise((resolve) => {
    const fpPath = `${filePath}.fp`
    const args = ['-y', '-v', 'error', '-i', filePath]
    if (maxSeconds) args.push('-t', String(maxSeconds))
    args.push('-f', 'chromaprint', '-fp_format', 'raw', fpPath)

    const ff = trackChild(spawn(FFMPEG_PATH, args))
    ff.on('close', (code) => {
      if (code !== 0) return resolve(null)
      fs.readFile(fpPath, (err, buf) => {
        fs.unlink(fpPath, () => {})
        if (err || !buf || buf.length < 4) return resolve(null)
        const n = Math.floor(buf.length / 4)
        const arr = new Int32Array(n)
        for (let i = 0; i < n; i++) arr[i] = buf.readInt32LE(i * 4)
        resolve(arr)
      })
    })
    ff.on('error', () => resolve(null))
  })
}

function popcount32 (x) {
  x = x - ((x >>> 1) & 0x55555555)
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  x = (x + (x >>> 4)) & 0x0f0f0f0f
  return (x * 0x01010101) >>> 24
}

// Brute-force the best alignment between two fingerprint arrays (they come
// from different sources, so there's no shared timestamp to rely on): slide
// one across the other and keep the lowest average bit-error-rate seen over
// a meaningful overlap. The same recording from two different sources lands
// around 5-15% error; two different songs land around 40-50% (chance level
// for a 32-bit fingerprint) — the separation is wide and reliable in
// practice (measured against real downloads while building this).
function compareFingerprints (a, b) {
  if (!a || !b || !a.length || !b.length) return null
  const minOverlap = Math.floor(Math.min(a.length, b.length) * 0.6)
  if (minOverlap < 10) return null // too short to say anything meaningful
  const maxShift = Math.max(a.length, b.length)
  let best = null
  for (let shift = -maxShift; shift <= maxShift; shift++) {
    let bits = 0
    let count = 0
    for (let i = 0; i < a.length; i++) {
      const j = i + shift
      if (j < 0 || j >= b.length) continue
      bits += popcount32(a[i] ^ b[j])
      count++
    }
    if (count < minOverlap) continue
    const errRate = bits / (count * 32)
    if (!best || errRate < best.errRate) best = { shift, errRate, overlap: count }
  }
  return best
}

// a bit-error-rate below this is confidently "same recording"; above it the
// two clips are essentially uncorrelated
const FINGERPRINT_MATCH_THRESHOLD = 0.25

// Returns true (verified match), false (verified MISMATCH — confidently the
// wrong audio), or null (couldn't check either way: no iTunes preview to
// compare against, or a fingerprinting step failed — not a strike against
// the track, just "unverified").
async function verifyAudioMatch (mp3Path, previewUrl, tempFolder, fileBase) {
  if (!previewUrl) return { verified: null, errRate: null }
  const previewPath = `${tempFolder}/${fileBase}_preview.m4a`
  try {
    if (!(await downloadTo(previewUrl, previewPath))) return { verified: null, errRate: null }

    const [previewFp, trackFp] = await Promise.all([
      fingerprintAudio(previewPath, null),
      fingerprintAudio(mp3Path, 90)
    ])
    if (!previewFp || !trackFp) return { verified: null, errRate: null }

    const match = compareFingerprints(previewFp, trackFp)
    if (!match) return { verified: null, errRate: null }

    return { verified: match.errRate <= FINGERPRINT_MATCH_THRESHOLD, errRate: match.errRate }
  } catch (err) {
    console.log('Audio verification error (treating as unverified):', err.message || err)
    return { verified: null, errRate: null }
  } finally {
    await fs.promises.rm(previewPath, { force: true })
  }
}

// 3) Use ffmpeg to apply metadata + optional cover art
function applyMetadataAndCover (mp3Path, coverPath, meta) {
  return new Promise((resolve, reject) => {
    // Make sure the temp file still ends in .mp3 so ffmpeg knows the format
    const tempOut = mp3Path.replace(/\.mp3$/i, '.tagged.mp3')

    const args = []

    // overwrite output if exists
    args.push('-y')

    // INPUTS
    args.push('-i', mp3Path) // audio
    if (coverPath) {
      args.push('-i', coverPath) // cover image
    }

    // MAPS
    if (coverPath) {
      // map audio & image
      args.push('-map', '0:a')
      args.push('-map', '1:v')
    } else {
      args.push('-map', '0:a')
    }

    // copy streams, don't re-encode
    args.push('-c', 'copy')

    // ensure proper ID3v2 + write ID3v1 for older players/iPods
    args.push('-id3v2_version', '3')
    args.push('-write_id3v1', '1')

    // metadata from CSV
    if (meta.title) args.push('-metadata', `title=${meta.title}`)
    if (meta.artist) args.push('-metadata', `artist=${meta.artist}`)
    if (meta.album) args.push('-metadata', `album=${meta.album}`)
    if (meta.genre) args.push('-metadata', `genre=${meta.genre}`)

    if (meta.year) {
      // ffmpeg's mp3 muxer maps "date" onto the ID3 year frame (TYER/TDRC);
      // a bare "year=" key is dropped, so write both for wide player support
      args.push('-metadata', `date=${meta.year}`)
      args.push('-metadata', `TYER=${meta.year}`)
    }

    // extra tags for cover
    if (coverPath) {
      args.push('-metadata:s:v', 'title=Album cover')
      args.push('-metadata:s:v', 'comment=Cover (front)')
    }

    // OUTPUT
    args.push(tempOut)

    const ff = trackChild(spawn(FFMPEG_PATH, args))

    ff.stderr.on('data', (d) => {
      // ffmpeg logs – useful for debugging
      process.stderr.write(d.toString())
    })

    ff.on('close', (code) => {
      if (code === 0) {
        // Replace original file with tagged version
        fs.promises
          .rename(tempOut, mp3Path)
          .then(async () => {
            // clean up cover file once we've embedded it
            if (coverPath) {
              try {
                await fs.promises.unlink(coverPath)
              } catch (e) {
                // ignore delete errors
              }
            }
            resolve()
          })
          .catch(reject)
      } else {
        // clean up temp on error
        fs.promises
          .unlink(tempOut)
          .catch(() => {})
          .finally(() => {
            reject(new Error('ffmpeg exited with code ' + code))
          })
      }
    })

    ff.on('error', (err) => reject(err))
  })
}

// what the page sees when it polls a job
function publicJob (job) {
  return {
    id: job.id,
    status: job.status, // running | review | ready | error
    total: job.total,
    done: job.done,
    downloaded: job.destDir ? job.savedPaths.length : job.mp3s.length,
    zipBytes: job.zipBytes,
    failures: job.failures.slice(0, 20),
    error: job.error,
    paused: !!job.paused,
    savedTo: job.destDir || null,
    pendingReview: job.pendingReview ? job.pendingReview.length : 0
  }
}

async function removeJob (job) {
  jobs.delete(job.id)
  clearTimeout(job.expiry)
  await fs.promises.rm(job.tempFolder, { recursive: true, force: true })
}

function failJob (job, message) {
  console.log(message)
  job.status = 'error'
  job.error = message
  removeJob(job).catch(() => {})
}

// Poll a job's progress
app.get('/progress', (req, res) => {
  const job = jobs.get(req.query.job)
  if (!job) return res.status(404).json({ error: 'Unknown job' })
  res.json(publicJob(job))
})

// Pause / resume a running job. Pausing takes effect between tracks (not
// mid-download) so we never have to kill a yt-dlp/ffmpeg process awkwardly.
app.post('/jobs/:id/pause', (req, res) => {
  const job = jobs.get(req.params.id)
  if (!job) return res.status(404).json({ error: 'Unknown job' })
  job.paused = true
  res.json({ ok: true })
})

app.post('/jobs/:id/resume', (req, res) => {
  const job = jobs.get(req.params.id)
  if (!job) return res.status(404).json({ error: 'Unknown job' })
  job.paused = false
  res.json({ ok: true })
})

// ---- Audio review (tracks that failed verification) ---------------------
// A job can land in status "review" with one or more tracks held back:
// list them, let the user play each one back, and let them approve or
// reject each individually before the job is allowed to finish.
app.get('/jobs/:id/review', (req, res) => {
  const job = jobs.get(req.params.id)
  if (!job) return res.status(404).json({ error: 'Unknown job' })
  res.json({
    items: job.pendingReview.map((item) => ({
      file: item.file,
      title: item.title,
      artist: item.artist,
      album: item.album,
      reason: item.reason,
      audioUrl: `/jobs/${encodeURIComponent(job.id)}/review-audio/${encodeURIComponent(item.file)}`
    }))
  })
})

// streams the held MP3 so the page can play it with a plain <audio> tag —
// express's sendFile handles Range requests on its own, so scrubbing works
app.get('/jobs/:id/review-audio/:file', (req, res) => {
  const job = jobs.get(req.params.id)
  if (!job) return res.status(404).end()
  const item = job.pendingReview.find((i) => i.file === req.params.file)
  if (!item) return res.status(404).end()
  res.sendFile(item.path, (err) => {
    if (err && !res.headersSent) res.status(404).end()
  })
})

app.post('/jobs/:id/review/:file/decide', async (req, res) => {
  const job = jobs.get(req.params.id)
  if (!job) return res.status(404).json({ error: 'Unknown job' })

  const idx = job.pendingReview.findIndex((i) => i.file === req.params.file)
  if (idx === -1) return res.status(404).json({ error: 'Unknown review item' })

  const [item] = job.pendingReview.splice(idx, 1)
  const approved = !!(req.body && req.body.approved)

  try {
    if (approved) {
      job.artistByFile[item.file] = item.artist
      job.albumByFile[item.file] = item.album
      if (job.destDir) {
        const savedPath = await saveTrackToDestDir(job.destDir, item.path, item.artist, item.album)
        job.savedPaths.push(savedPath)
      }
      console.log('Review approved:', item.file)
    } else {
      await fs.promises.rm(item.path, { force: true })
      job.failures.push(`${item.title} ${item.artist} — rejected during review (${item.reason})`)
      console.log('Review rejected:', item.file)
    }
  } catch (err) {
    return res.status(500).json({ error: err.message || String(err) })
  }

  res.json({ ok: true, remaining: job.pendingReview.length })
})

// Once every held track has an approve/reject decision, this resumes the
// normal completion flow (ZIP it up, or confirm the destination-folder save)
app.post('/jobs/:id/finish-review', (req, res) => {
  const job = jobs.get(req.params.id)
  if (!job) return res.status(404).json({ error: 'Unknown job' })
  if (job.status !== 'review') {
    return res.status(400).json({ error: 'This job is not waiting on review.' })
  }
  if (job.pendingReview.length) {
    return res.status(400).json({
      error: `${job.pendingReview.length} track(s) still need a decision before finishing.`
    })
  }

  job.status = 'running'
  res.json({ ok: true })
  finishJob(job, job.total).catch((err) => failJob(job, 'Unexpected error: ' + (err.message || err)))
})

// Start a job: parse the CSV, kick off the downloads, return the job id
app.post('/upload', upload.single('csv'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No CSV file was uploaded.' })
  }

  const csvPath = req.file.path
  const songs = []
  const userQuality = req.body.quality || '0'

  fs.createReadStream(csvPath)
    .pipe(csv())
    .on('data', (row) => songs.push(row))
    .on('error', (err) => {
      fs.promises.rm(csvPath, { force: true }).catch(() => {})
      res.status(400).json({ error: 'Could not parse CSV: ' + err.message })
    })
    .on('end', () => {
      // the CSV is fully in memory now
      fs.promises.rm(csvPath, { force: true }).catch(() => {})

      if (!songs.length) {
        return res.status(400).json({ error: 'The CSV had no rows.' })
      }

      const job = {
        id: String(Date.now()),
        status: 'running',
        total: songs.length,
        done: 0,
        mp3s: [],
        artistByFile: {}, // filename -> artist, used to group the ZIP by artist folder
        albumByFile: {}, // filename -> album, used for the album sub-folder
        zipBytes: 0,
        failures: [],
        error: null,
        tempFolder: path.join(WORK_DIR, 'mp3s_' + Date.now()),
        expiry: null,
        paused: false,
        destDir: (req.body.destDir || '').trim() || null,
        savedPaths: [], // only used when destDir is set — files saved so far
        pendingReview: [] // tracks held for the user to play & approve/reject
      }
      jobs.set(job.id, job)
      fs.mkdirSync(job.tempFolder)

      res.json({ jobId: job.id })

      runJob(job, songs, userQuality).catch((err) => {
        failJob(job, 'Unexpected error: ' + (err.message || err))
      })
    })
})

async function runJob (job, songs, userQuality) {
  const { tempFolder, failures } = job

  // wait for the yt-dlp update check before touching the binary
  await ytDlpReady

  // Bail out now rather than downloading for minutes and handing back a ZIP
  // the browser has no room to save.
  const needed = songs.length * ESTIMATED_BYTES_PER_TRACK * PEAK_COPIES
  const freeBefore = await freeSpace(WORK_DIR)

  if (freeBefore < needed) {
    failJob(
      job,
      `Not enough disk space. ${songs.length} tracks need about ` +
        `${formatBytes(needed)} free, but only ${formatBytes(freeBefore)} ` +
        'is available. Free up space, pick a lower quality, or split the ' +
        'CSV into smaller batches.'
    )
    return
  }

  let trackNumber = 0

  for (const s of songs) {
    trackNumber++

    // paused between tracks (not mid-download) — simple, and avoids killing
    // a yt-dlp/ffmpeg process awkwardly mid-flight
    while (job.paused) {
      await new Promise((r) => setTimeout(r, 500))
    }

    try {
      // UNIVERSAL FIELD DETECTION

      let title = getField(s, [
        'title',
        'Title',
        'track',
        'Track',
        'track_name',
        'Track Name',
        'trackName',
        'name',
        'Name',
        'song',
        'Song'
      ])

      let artist = getField(s, [
        'artist',
        'Artist',
        'artists',
        'Artists',
        'artist_name',
        'Artist Name',
        'singer',
        'Singer',
        'performer',
        'Performer'
      ])

      const album = getField(s, [
        'album',
        'Album',
        'album_name',
        'Album Name',
        'albumName',
        'record',
        'Record',
        'release',
        'Release'
      ])

      const year = getYear(s)
      const genre = getGenre(s)

      // No artist column at all (common with YouTube-playlist exporters):
      // try to recover "Artist" / "Song" from a "Artist - Song" style title
      // before giving up on the row.
      if (!artist && title) {
        const guess = splitTitleIntoArtistAndTitle(title)
        if (guess) {
          artist = guess.artist
          title = cleanVideoTitleTags(guess.title)
          console.log(`No artist column — guessed "${artist}" / "${title}" from the title`)
        }
      }

      if (!title || !artist) {
        console.log('Skipping row (no title/artist):', s)
        failures.push('Row with no title/artist')
        continue
      }

      const query = `${title} ${artist}`
      console.log('Searching:', query)

      const results = await yts(query)
      const candidates = (results.videos || []).slice(0, 3)
      if (!candidates.length) {
        console.log('No video found for:', query)
        failures.push(`${query} — no YouTube match`)
        continue
      }

      // Look up the real recording on iTunes once per track (independent of
      // which YouTube video we end up using) so we have its 30s preview
      // clip to audio-check candidates against, and its artwork for later.
      const itunesHit = await findItunesMatch({ title, artist, album })
      if (itunesHit && itunesHit.previewUrl) {
        console.log(`iTunes reference found for "${query}" — will audio-verify`)
      } else {
        console.log(`No iTunes preview for "${query}" — downloading unverified`)
      }

      // filename ONLY from title, with spaces (no underscores)
      const fileBase = makeFileBaseFromTitle(title)

      // Try candidates in order. A confirmed audio match wins immediately;
      // with no way to verify, the first candidate is accepted as before
      // (best effort — unchanged from the original behaviour); a confirmed
      // MISMATCH moves on to the next candidate instead of keeping a video
      // we positively know is wrong.
      let video = null
      let mp3Path = null
      let verifyResult = { verified: null, errRate: null }
      let bestWrongAttempt = null // the least-bad mismatch, kept as a last resort

      for (let attempt = 0; attempt < candidates.length; attempt++) {
        const candidate = candidates[attempt]
        const workBase = `track_${trackNumber}_${attempt}`
        const outputTemplate = `${tempFolder}/${workBase}.%(ext)s`
        const attemptPath = `${tempFolder}/${workBase}.mp3`

        await downloadMP3(candidate.url, outputTemplate, userQuality)

        if (!fs.existsSync(attemptPath)) {
          console.log('yt-dlp produced no MP3 for:', query, '(candidate', attempt + 1, ')')
          continue
        }

        const result = await verifyAudioMatch(
          attemptPath,
          itunesHit && itunesHit.previewUrl,
          tempFolder,
          workBase
        )

        if (result.verified === false) {
          console.log(
            `Audio check FAILED for "${query}" candidate ${attempt + 1} ` +
              `(${(result.errRate * 100).toFixed(0)}% different) — trying next result`
          )
          if (!bestWrongAttempt || result.errRate < bestWrongAttempt.errRate) {
            if (bestWrongAttempt) await fs.promises.rm(bestWrongAttempt.path, { force: true })
            bestWrongAttempt = { path: attemptPath, video: candidate, errRate: result.errRate }
          } else {
            await fs.promises.rm(attemptPath, { force: true })
          }
          continue
        }

        // verified true, or null (unverifiable) — accept this candidate
        video = candidate
        mp3Path = attemptPath
        verifyResult = result
        if (bestWrongAttempt) await fs.promises.rm(bestWrongAttempt.path, { force: true })
        break
      }

      if (!video && bestWrongAttempt) {
        // every candidate failed verification — keep the closest one rather
        // than drop the track entirely, but flag it loudly so it's obvious
        // which tracks to double-check before trusting the batch
        video = bestWrongAttempt.video
        mp3Path = bestWrongAttempt.path
        verifyResult = { verified: false, errRate: bestWrongAttempt.errRate }
      }

      if (!video || !mp3Path) {
        console.log('No usable MP3 for:', query)
        failures.push(`${query} — no MP3 produced`)
        continue
      }

      if (verifyResult.verified === false) {
        console.log(`Held for review: ${query} (${(verifyResult.errRate * 100).toFixed(0)}% different from the official preview)`)
      }

      // 2) fetch nice square album art (movie/album style)
      const coverPath = await fetchAlbumArt(itunesHit, video, tempFolder, fileBase)

      // 3) apply metadata from CSV + embed cover
      try {
        await applyMetadataAndCover(mp3Path, coverPath, {
          title,
          artist,
          album,
          year,
          genre
        })
      } catch (tagErr) {
        console.log(
          'Tagging / cover error (keeping audio anyway):',
          tagErr
        )
      }

      const finalPath = await renameToUniqueTitle(
        mp3Path,
        tempFolder,
        fileBase
      )

      if (verifyResult.verified === false) {
        // held, not finalized — the user has to play it back and
        // approve/reject it before it's allowed into the ZIP / destination
        // folder; it stays in the temp folder either way for now
        job.pendingReview.push({
          file: path.basename(finalPath),
          path: path.resolve(finalPath),
          title,
          artist,
          album,
          reason: `${(verifyResult.errRate * 100).toFixed(0)}% different from the official preview`
        })
        continue
      }

      job.artistByFile[path.basename(finalPath)] = artist
      job.albumByFile[path.basename(finalPath)] = album

      if (job.destDir) {
        const savedPath = await saveTrackToDestDir(job.destDir, finalPath, artist, album)
        job.savedPaths.push(savedPath)
        console.log('Tagged & Saved:', savedPath)
      } else {
        console.log('Tagged & Downloaded:', finalPath)
      }
    } catch (err) {
      console.log('Error downloading:', err.stderr || err.message || err)
      failures.push(describeRowFailure(s, err))
    } finally {
      job.done++
    }
  }

  if (job.pendingReview.length) {
    // one or more tracks failed audio verification — hold the whole job
    // here until the user plays them back and approves/rejects each one;
    // POST /jobs/:id/finish-review resumes finishJob() once the list is clear
    job.status = 'review'
    console.log(`${job.pendingReview.length} track(s) need review before this job can finish`)
    return
  }

  await finishJob(job, songs.length)
}

// Shared completion logic for both the CSV batch job and the single-track
// direct-download job: either the files were already streamed straight to
// the user's chosen destination folder track-by-track (nothing left to do
// but report success), or they're sitting in the temp folder waiting to be
// zipped up for the browser to download, same as before destDir existed.
async function finishJob (job, totalCount) {
  if (job.destDir) {
    await fs.promises.rm(job.tempFolder, { recursive: true, force: true }).catch(() => {})

    if (!job.savedPaths.length) {
      failJob(job, 'No songs could be downloaded.')
      return
    }

    job.status = 'ready'
    job.expiry = setTimeout(() => removeJob(job).catch(() => {}), JOB_TTL_MS)
    console.log(
      `Saved ${job.savedPaths.length} of ${totalCount} track(s) to ${job.destDir}` +
        (job.failures.length ? ` (${job.failures.length} failed)` : '')
    )
    return
  }

  const mp3s = fs
    .readdirSync(job.tempFolder)
    .filter((f) => f.toLowerCase().endsWith('.mp3'))

  if (!mp3s.length) {
    failJob(job, 'No songs could be downloaded.')
    return
  }

  // Re-check with the real sizes now that the MP3s exist: the ZIP the browser
  // saves is about the size of the audio inside it.
  const zipBytes = mp3s.reduce(
    (sum, name) => sum + fs.statSync(path.join(job.tempFolder, name)).size,
    0
  )
  const neededNow = zipBytes * (PEAK_COPIES - 1)
  const freeNow = await freeSpace(WORK_DIR)

  if (freeNow < neededNow) {
    failJob(
      job,
      `Downloaded ${mp3s.length} tracks (${formatBytes(zipBytes)}), but ` +
        `saving the ZIP needs ${formatBytes(neededNow)} free and only ` +
        `${formatBytes(freeNow)} is available. Free up some disk space and ` +
        'try again.'
    )
    return
  }

  job.mp3s = mp3s
  job.zipBytes = zipBytes
  job.status = 'ready'
  job.expiry = setTimeout(() => {
    console.log(`Job ${job.id} was never downloaded, cleaning up`)
    removeJob(job).catch(() => {})
  }, JOB_TTL_MS)

  console.log(
    `Ready: ${mp3s.length} of ${totalCount} tracks, ${formatBytes(zipBytes)}` +
      (job.failures.length ? ` (${job.failures.length} failed)` : '')
  )
}

// Stream the ZIP as a normal browser download. Nothing is buffered on either
// side: archiver reads the MP3s and the browser writes straight to disk.
app.get('/download/:id', (req, res) => {
  const job = jobs.get(req.params.id)

  if (!job || job.status !== 'ready') {
    return res
      .status(404)
      .send('This download is no longer available. Run the CSV again.')
  }

  // a second click while the first download is running would fight over the
  // same files, so hand the job to this response only
  jobs.delete(job.id)
  clearTimeout(job.expiry)

  res.setHeader('Content-Type', 'application/zip')
  res.setHeader('Content-Disposition', 'attachment; filename="songs.zip"')

  // store, don't deflate: MP3s are already compressed, so deflating 100s of MB
  // of audio burns CPU for about nothing
  const zip = archiver('zip', { store: true })
  zip.on('error', (err) => console.log('ZIP error:', err))
  zip.pipe(res)

  // add the MP3s by name, grouped into an Artist/Album folder so the ZIP
  // comes out pre-organized; a leftover cover JPG can't sneak in since we
  // only ever add files from job.mp3s
  for (const name of job.mp3s) {
    const artistFolder = makeArtistFolderName(job.artistByFile[name])
    const albumFolder = makeAlbumFolderName(job.albumByFile[name])
    zip.file(path.join(job.tempFolder, name), { name: `${artistFolder}/${albumFolder}/${name}` })
  }

  // only remove the temp files once the ZIP has actually been streamed out
  res.on('close', () => {
    if (res.writableFinished) {
      console.log(`ZIP sent (${formatBytes(job.zipBytes)})`)
    } else {
      console.log('Browser disconnected before the ZIP finished')
    }
    fs.promises
      .rm(job.tempFolder, { recursive: true, force: true })
      .catch(() => {})
  })

  zip.finalize()
})

// ---- Direct downloader ---------------------------------------------------
// Paste a single YouTube link, get an MP3 back — no search, no iTunes
// lookup, no audio verification. Deliberately the "I know exactly what I
// want, just grab it" shortcut, as opposed to the CSV playlist pipeline.
app.post('/direct-download', (req, res) => {
  const { url, quality, destDir } = req.body || {}

  if (!url || !/^https?:\/\/(www\.|music\.)?(youtube\.com|youtu\.be)\//i.test(String(url))) {
    return res.status(400).json({ error: 'Please paste a YouTube video link.' })
  }

  const job = {
    id: String(Date.now()),
    status: 'running',
    total: 1,
    done: 0,
    mp3s: [],
    artistByFile: {},
    albumByFile: {},
    zipBytes: 0,
    failures: [],
    error: null,
    tempFolder: path.join(WORK_DIR, 'mp3s_' + Date.now()),
    expiry: null,
    paused: false,
    destDir: (destDir || '').trim() || null,
    savedPaths: [],
    pendingReview: [] // direct downloads skip verification, so this stays empty
  }
  jobs.set(job.id, job)
  fs.mkdirSync(job.tempFolder)

  res.json({ jobId: job.id })

  runDirectDownload(job, String(url).trim(), quality || '0').catch((err) => {
    failJob(job, 'Unexpected error: ' + (err.message || err))
  })
})

async function runDirectDownload (job, url, userQuality) {
  await ytDlpReady

  try {
    console.log('Direct download:', url)

    let info
    try {
      info = await youtubedl(url, {
        dumpSingleJson: true,
        noPlaylist: true,
        skipDownload: true,
        ffmpegLocation: FFMPEG_PATH
      })
    } catch (err) {
      failJob(job, 'Could not read that link: ' + (err.stderr || err.message || err))
      return
    }

    // YouTube Music uploads sometimes carry real track/artist/album tags.
    // Plain videos don't, and their titles are usually "Artist - Song" —
    // split that out so the title tag isn't a redundant "Artist - Artist -
    // Song", and clean up the usual "(Official Video)"/"[Lyrics]" noise.
    let title = info.track || info.title || 'Untitled'
    let artist = info.artist || info.uploader || info.channel || 'Unknown Artist'
    const album = info.album || ''

    if (!info.track) {
      const split = splitTitleIntoArtistAndTitle(title)
      // Only trust the split when its artist half roughly matches the
      // channel/uploader we already have — guards against videos whose
      // title just happens to contain a hyphen for unrelated reasons
      // (e.g. "How X Almost Went Bankrupt - The Full Story").
      const looksLikeSameArtist = split && artist &&
        split.artist.toLowerCase().includes(artist.toLowerCase().slice(0, 6))
      if (split && (!info.uploader && !info.channel || looksLikeSameArtist)) {
        title = split.title
        artist = split.artist
      }
    }
    title = cleanVideoTitleTags(title)

    const fileBase = makeFileBaseFromTitle(title)
    const workBase = 'track_1'
    const outputTemplate = `${job.tempFolder}/${workBase}.%(ext)s`
    const mp3Path = `${job.tempFolder}/${workBase}.mp3`

    await downloadMP3(url, outputTemplate, userQuality)

    if (!fs.existsSync(mp3Path)) {
      failJob(job, 'yt-dlp produced no MP3 for that link.')
      return
    }

    // cover art from the video thumbnail only — no iTunes lookup, by design
    const coverPath = await fetchThumbnailCover(
      [
        info.id ? `https://i.ytimg.com/vi/${info.id}/maxresdefault.jpg` : null,
        info.thumbnail
      ],
      job.tempFolder,
      workBase
    )

    try {
      await applyMetadataAndCover(mp3Path, coverPath, { title, artist, album })
    } catch (tagErr) {
      console.log('Tagging / cover error (keeping audio anyway):', tagErr)
    }

    let finalPath = await renameToUniqueTitle(mp3Path, job.tempFolder, fileBase)
    job.artistByFile[path.basename(finalPath)] = artist
    job.albumByFile[path.basename(finalPath)] = album

    if (job.destDir) {
      finalPath = await saveTrackToDestDir(job.destDir, finalPath, artist, album)
      job.savedPaths.push(finalPath)
    }

    job.done = 1
    console.log('Direct download done:', finalPath)
    await finishJob(job, 1)
  } catch (err) {
    failJob(job, 'Unexpected error: ' + (err.message || err))
  }
}

// ---- Playlist link -> CSV ------------------------------------------------
// Paste a Spotify or YouTube playlist link and get back a CSV in the same
// shape the rest of the app already understands (Title, Artist, Album),
// either to save locally or to feed straight into the normal CSV pipeline.
function csvEscape (value) {
  const s = String(value == null ? '' : value)
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"'
  return s
}

function rowsToCsv (rows) {
  const header = 'Title,Artist,Album'
  const lines = rows.map((r) =>
    [csvEscape(r.title), csvEscape(r.artist), csvEscape(r.album || '')].join(',')
  )
  return [header, ...lines].join('\r\n') + '\r\n'
}

// Spotify's playlist page requires login, but the public *embed* widget
// (used to show a playlist preview on other sites) doesn't, and ships the
// full track list as JSON in the page — no API key needed. The widget is
// capped at the first 50 tracks; longer playlists need a dedicated exporter.
async function buildCsvFromSpotify (url) {
  const m = url.match(/playlist\/([a-zA-Z0-9]+)/)
  if (!m) throw new Error('Could not find a playlist id in that Spotify link.')

  const embedUrl = `https://open.spotify.com/embed/playlist/${m[1]}`
  const res = await fetch(embedUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } })
  if (!res.ok) throw new Error('Could not reach Spotify for that playlist (is it public?).')

  const html = await res.text()
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s)
  if (!match) throw new Error('Could not read that Spotify playlist (the page layout may have changed).')

  let data
  try {
    data = JSON.parse(match[1])
  } catch (err) {
    throw new Error('Could not parse that Spotify playlist page.')
  }

  const entity = data?.props?.pageProps?.state?.data?.entity
  const trackList = entity?.trackList
  if (!trackList || !trackList.length) {
    throw new Error('That Spotify playlist looks empty, private, or unavailable.')
  }

  const rows = trackList
    .filter((t) => t.entityType === 'track')
    .map((t) => ({
      title: t.title || 'Untitled',
      artist: String(t.subtitle || '').replace(/\u00a0/g, ' '),
      album: ''
    }))

  const note = trackList.length >= 50
    ? "Spotify's public embed only exposes the first 50 tracks of a playlist — for longer playlists, export with a tool like chosic.com and upload that CSV instead."
    : ''

  return { csv: rowsToCsv(rows), name: entity.name || 'playlist', count: rows.length, note }
}

// YouTube playlists: yt-dlp can list them without downloading anything.
// Flat mode doesn't give a separate artist field, but our CSV pipeline
// already recovers "Artist - Title" from the raw title for exactly this
// case (the same logic that handles YouTube-exported playlist CSVs).
async function buildCsvFromYoutubePlaylist (url) {
  let info
  try {
    info = await youtubedl(url, {
      flatPlaylist: true,
      dumpSingleJson: true,
      skipDownload: true,
      ffmpegLocation: FFMPEG_PATH
    })
  } catch (err) {
    throw new Error('Could not read that YouTube playlist: ' + (err.stderr || err.message || err))
  }

  const entries = (info.entries || []).filter(Boolean)
  if (!entries.length) throw new Error('That YouTube playlist looks empty, private, or unavailable.')

  const rows = entries.map((e) => ({
    title: e.title || 'Untitled',
    // Deliberately leave artist blank rather than trust the channel name
    // (often a handle like "BANGTANTV" or "42 dugg Music", not the real
    // artist) — the existing CSV pipeline already recovers "Artist - Title"
    // out of a raw video title plus verifies the match against iTunes,
    // which is more reliable than a guessed channel name.
    artist: '',
    album: ''
  }))

  return { csv: rowsToCsv(rows), name: info.title || 'playlist', count: rows.length, note: '' }
}

async function buildPlaylistCsv (url) {
  if (/open\.spotify\.com\/playlist\//i.test(url)) return buildCsvFromSpotify(url)
  if (/(youtube\.com\/playlist|[?&]list=)/i.test(url)) return buildCsvFromYoutubePlaylist(url)
  throw new Error("That doesn't look like a Spotify or YouTube playlist link.")
}

app.post('/playlist-to-csv', async (req, res) => {
  const { url } = req.body || {}
  if (!url) return res.status(400).json({ error: 'Please paste a playlist link.' })

  try {
    const result = await buildPlaylistCsv(String(url).trim())
    res.json(result)
  } catch (err) {
    console.log('playlist-to-csv error:', err.message || err)
    res.status(400).json({ error: err.message || String(err) })
  }
})

if (require.main === module) {
  const port = process.env.PORT || 3000
  app.listen(port, () => console.log(`Server running at http://localhost:${port}`))
}

module.exports = {
  app,
  killAllChildren,
  fetchAlbumArt,
  findItunesMatch,
  itunesResultMatches,
  splitArtists,
  looseText,
  splitTitleIntoArtistAndTitle,
  cleanVideoTitleTags,
  makeArtistFolderName,
  makeAlbumFolderName,
  getMainArtist,
  normalizeKey,
  getField,
  fingerprintAudio,
  compareFingerprints,
  verifyAudioMatch
}
