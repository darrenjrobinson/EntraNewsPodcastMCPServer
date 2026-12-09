/**
 * yt-dlp wrappers for the ingest pipeline. yt-dlp is an external binary
 * (pipx/winget install) used ONLY at ingest time — it is never required on
 * end-user machines running the published MCP server.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'fs';
import * as path from 'path';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

// YouTube's datacenter-IP bot detection on general page/API requests. When
// this fires, abort the whole run loudly rather than producing a silently
// partial database.
const BOT_BLOCK_RE = /sign in to confirm|not a bot|HTTP Error 429|HTTP Error 403/i;

// yt-dlp's YouTube extractor requires a TLS impersonation backend for caption
// downloads. Without one YouTube still answers with an HTTP 403, so this must
// be tested BEFORE BOT_BLOCK_RE: the 403 is the symptom, the missing backend
// is the cause, and the two have completely different remedies.
const IMPERSONATION_RE = /no impersonate target is available/i;

// YouTube's caption/timedtext endpoint returning 429 has (at least) three
// distinct causes we've seen directly, and — deliberately — this does NOT
// assert which one fired for a given failure:
//   1. No PO (Proof-of-Origin) token supplied for the web/web_safari clients
//      yt-dlp uses by default — see yt-dlp#13831 and the PO Token Guide.
//   2. Requesting a translated-caption bucket on a multi-audio-track video
//      (see captionCandidates below) — confirmed 2026-09-09 to still 429
//      even WITH a working PO token provider (reproduced on C7nc-itxl28
//      immediately after the provider was verified working on a different
//      video). A missing token is not a valid inference from this text alone.
//   3. An UPLOADED (manual) "en" track on a multi-audio-track video — seen
//      2026-12-02 on dlVurlF98gg (21 dub tracks, first such episode to also
//      have uploaded captions): CI got a 429 for it with a working PO token
//      provider, while the same track downloaded fine from a home IP on an
//      older yt-dlp. Why CI is refused is NOT established. fetchVideo
//      therefore treats a 429 as per-track and falls back to the next
//      candidate (the native auto "en-orig") rather than aborting.
// yt-dlp's stderr here is non-verbose (we don't pass -v), so we can't
// distinguish the two from the message text — CaptionRateLimitedError below
// names both possible remedies rather than confidently diagnosing one.
// What IS solid, proven across four different exit IPs today: this is not
// an IP/proxy problem either way. Must be tested BEFORE the general
// BOT_BLOCK_RE (same 429 text) since neither of these remedies is "set
// YTDLP_PROXY".
const SUBTITLE_RATE_LIMIT_RE = /unable to download video subtitles.*HTTP Error 429/is;

/**
 * yt-dlp prints warnings first and the fatal ERROR last, so truncating the
 * head of stderr can hide the real cause behind repeated warnings. Prefer
 * explicit ERROR: lines; otherwise keep the tail.
 */
function failureDetail(detail: string, limit = 1500): string {
  const errors = detail
    .split('\n')
    .filter((l) => /^\s*ERROR:/i.test(l))
    .map((l) => l.trim());
  if (errors.length > 0) return errors.join(' | ').slice(0, limit);
  return detail.trim().slice(-limit);
}

/**
 * Base for failures that will affect every subsequent video identically — the
 * ingest aborts on these rather than building a silently partial database.
 */
export class IngestBlockedError extends Error {}

export class BotBlockedError extends IngestBlockedError {
  /**
   * @param attempts When > 0, the request went through YTDLP_PROXY and was
   *   bot-checked on every one of this many attempts, so "set a proxy" is
   *   not the advice to give.
   */
  constructor(detail: string, attempts = 0) {
    super(
      attempts > 0
        ? `BOT_BLOCKED: YouTube bot-checked the YTDLP_PROXY exit IP on all ` +
            `${attempts} attempts. The proxy's IP pool may be flagged right ` +
            `now: re-run later, widen the proxy's geo-targeting (e.g. drop a ` +
            `_city-… modifier), or re-run the ingest from a residential IP ` +
            `and upload the DB manually (see README "Manual database ` +
            `refresh"). Detail: ${detail}`
        : `BOT_BLOCKED: YouTube is blocking transcript downloads from this IP. ` +
            `Set YTDLP_PROXY to route requests through a proxy, or re-run the ` +
            `ingest from a residential IP and upload the DB manually ` +
            `(see README "Manual database refresh"). Detail: ${detail}`
    );
    this.name = 'BotBlockedError';
  }
}

export class ImpersonationUnavailableError extends IngestBlockedError {
  constructor(detail: string) {
    super(
      `IMPERSONATION_UNAVAILABLE: yt-dlp needs a TLS impersonation backend to ` +
        `download YouTube captions, but none is installed. Install yt-dlp with ` +
        `the curl-cffi extra: pipx install "yt-dlp[default,curl-cffi]". This is ` +
        `NOT an IP or proxy problem — setting YTDLP_PROXY will not help. ` +
        `Detail: ${detail}`
    );
    this.name = 'ImpersonationUnavailableError';
  }
}

export class CaptionRateLimitedError extends IngestBlockedError {
  /** yt-dlp's own error text, kept so a caller can re-throw with more context. */
  readonly detail: string;

  /**
   * @param tried Caption tracks that were each attempted and each 429'd, as
   *   'manual "en"' / 'auto "en-orig"'. Empty when thrown for a single yt-dlp
   *   call; fetchVideo fills it in once every candidate has failed.
   */
  constructor(detail: string, tried: string[] = []) {
    super(
      `CAPTION_RATE_LIMITED: YouTube's caption endpoint is rejecting subtitle ` +
        `downloads with 429` +
        (tried.length > 0 ? ` for every English track tried (${tried.join(', ')})` : '') +
        `. Known causes — the message text alone can't tell you which: ` +
        `(1) no PO (Proof-of-Origin) token is being supplied — see README ` +
        `"PO token provider (yt-dlp caption downloads)"; (2) this video has ` +
        `multiple audio/dub tracks and the requested key is the translated ` +
        `bucket rather than a native "-orig" transcript; (3) this video has ` +
        `multiple audio/dub tracks plus an uploaded "en" track that CI is ` +
        `refused — the ingest falls back to the auto "-orig" track for that, ` +
        `so seeing this error means the fallback 429'd too. Check ` +
        `captionCandidates' result for this video. This is NOT an IP/proxy ` +
        `problem — YTDLP_PROXY will not help (causes 1 and 2 reproduced ` +
        `identically from four different exit IPs). Detail: ${detail}`
    );
    this.name = 'CaptionRateLimitedError';
    this.detail = detail;
  }
}

export interface PlaylistEntry {
  video_id: string;
  title: string;
}

export interface VideoChapter {
  start_time: number;
  end_time: number;
  title: string;
}

export interface VideoInfo {
  id: string;
  title: string;
  channel: string;
  upload_date: string; // YYYYMMDD
  duration: number | null;
  webpage_url: string;
  description: string | null;
  chapters: VideoChapter[] | null;
  subtitles?: Record<string, unknown>;
  automatic_captions?: Record<string, unknown>;
}

export interface VideoFetchResult {
  info: VideoInfo;
  captionPath: string | null;
  captionFormat: 'json3' | 'vtt' | null;
  /** Which bucket the downloaded track came from — not merely what was listed. */
  transcriptSource: 'manual' | 'auto' | null;
  /** yt-dlp caption key actually downloaded, e.g. "en" or "en-orig". */
  captionLang: string | null;
  /**
   * Tracks that were tried first and 429'd before one worked, as
   * 'manual "en"' / 'auto "en-orig"'. Empty on the normal path.
   */
  captionSkipped: string[];
}

// A rotating residential proxy hands out a different exit IP per connection,
// and occasionally that IP is one YouTube has already flagged — seen
// 2026-12-09 (run 48391748256): the playlist listing went through the proxy
// fine, then the very next request was bot-checked, on a video that loaded
// normally from a home IP. A fresh attempt gets a fresh IP, so bot-checks
// through a proxy are retried after these delays before aborting. Without a
// proxy the runner's IP won't change, so there's nothing to retry.
const PROXY_BOT_RETRY_DELAYS_MS = [20_000, 45_000];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runYtDlp(args: string[]): Promise<{ stdout: string; stderr: string }> {
  // Escape hatch for datacenter-IP blocking: route all yt-dlp traffic through
  // a proxy (e.g. residential) without touching any call site.
  const proxy = process.env.YTDLP_PROXY;
  const fullArgs = proxy ? ['--proxy', proxy, ...args] : args;
  const maxAttempts = proxy ? PROXY_BOT_RETRY_DELAYS_MS.length + 1 : 1;

  for (let attempt = 1; ; attempt++) {
    try {
      return await execFileAsync('yt-dlp', fullArgs, { maxBuffer: MAX_BUFFER });
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = `${e.stderr ?? ''}\n${e.message ?? ''}`;
      if (IMPERSONATION_RE.test(detail)) {
        throw new ImpersonationUnavailableError(failureDetail(detail));
      }
      if (SUBTITLE_RATE_LIMIT_RE.test(detail)) {
        throw new CaptionRateLimitedError(failureDetail(detail));
      }
      if (BOT_BLOCK_RE.test(detail)) {
        if (attempt < maxAttempts) {
          const delay = PROXY_BOT_RETRY_DELAYS_MS[attempt - 1];
          console.log(
            `[ingest]   bot-check via proxy, retrying in ${delay / 1000}s ` +
              `for a new exit IP (attempt ${attempt + 1}/${maxAttempts})…`
          );
          await sleep(delay);
          continue;
        }
        throw new BotBlockedError(failureDetail(detail), proxy ? attempt : 0);
      }
      throw err;
    }
  }
}

export async function ytDlpVersion(): Promise<string> {
  const { stdout } = await runYtDlp(['--version']);
  return stdout.trim();
}

/** List all videos in a playlist (one network call, newest data from YouTube). */
export async function listPlaylist(playlistUrl: string): Promise<PlaylistEntry[]> {
  const { stdout } = await runYtDlp([
    '--flat-playlist',
    '--print', '%(id)s|%(title)s',
    '--sleep-requests', '1.5',
    '--retries', '5',
    '--retry-sleep', '5',
    playlistUrl,
  ]);

  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      // YouTube video IDs are always 11 characters; titles may contain '|'
      const sep = line.indexOf('|');
      return { video_id: line.slice(0, sep), title: line.slice(sep + 1) };
    })
    .filter((e) => e.video_id.length === 11);
}

/**
 * Some videos (multi-audio-track uploads — YouTube's dubbing feature) split
 * their caption listing into per-track native "<lang>-orig" transcripts plus
 * a separate bare "<lang>" bucket that bundles auto-*translations* FROM every
 * other track INTO <lang>. The bare bucket is what a naive 'en.*,en' pattern
 * matches first (alphabetically "en" sorts before "en-orig"), and YouTube's
 * translate-on-the-fly timedtext endpoint throttles that bucket far more
 * aggressively (immediate 429) than a direct transcript — confirmed
 * 2026-09-09 on C7nc-itxl28: 20 dub tracks, "en-orig" downloads cleanly,
 * "en" 429s every time regardless of IP/PO-token, and yt-dlp aborts the
 * whole fetch on that first failure before ever trying "en-orig". So: look
 * at what's actually available before requesting, and ask for exactly one
 * key — never a pattern that can match both the safe and risky variant.
 *
 * yt-dlp names the native key "<lang>-orig" OR "<lang>-<REGION>-orig" — this
 * video's own caption list has both shapes for other languages (es-US-orig,
 * pt-BR-orig, nl-NL-orig alongside plain ar-orig, ja-orig, ...), so a
 * regionally-qualified English original (en-US-orig, en-GB-orig) is a real
 * possibility on some future video, not just a hypothetical. Both patterns
 * below are fully anchored so a code that merely starts with "en" (e.g. the
 * ISO 639-2 Middle English code "enm") can never match.
 *
 * Returns an ORDERED list rather than one key, because the best-looking
 * track is not always downloadable: on dlVurlF98gg (2026-12-02, 21 dub
 * tracks AND an uploaded "en" track) CI was 429'd on the uploaded track
 * while auto "en-orig" was available. Uploaded captions still go first —
 * they're the cleaner transcript when they can be fetched — with the auto
 * track as the fallback. At most one key per bucket, so the translated bare
 * "en" bucket is still never requested when a native "-orig" key exists.
 */
interface CaptionCandidate {
  lang: string;
  source: 'manual' | 'auto';
}

function captionCandidates(info: VideoInfo): CaptionCandidate[] {
  const findEnglish = (keys: string[]): string | null =>
    keys.find((k) => /^en(-[a-z]+)?-orig$/i.test(k)) ??
    keys.find((k) => /^en(-[a-z]+)?$/i.test(k)) ??
    null;

  const manual = findEnglish(Object.keys(info.subtitles ?? {}));
  const auto = findEnglish(Object.keys(info.automatic_captions ?? {}));

  const candidates: CaptionCandidate[] = [];
  if (manual) candidates.push({ lang: manual, source: 'manual' });
  if (auto) candidates.push({ lang: auto, source: 'auto' });
  return candidates;
}

/**
 * Fetch metadata + captions for one video. Metadata first (to see which
 * caption language keys actually exist — see captionCandidates above), then
 * one yt-dlp call per candidate track until one downloads. Prefers uploaded
 * (manual) captions over auto-generated; prefers json3 (each word appears
 * exactly once with its own offset — no VTT rolling-window duplication) over
 * vtt.
 *
 * A 429 on one track moves on to the next candidate; it only becomes a
 * run-aborting CaptionRateLimitedError once every candidate has 429'd.
 */
export async function fetchVideo(videoId: string, tmpDir: string): Promise<VideoFetchResult> {
  fs.mkdirSync(tmpDir, { recursive: true });

  await runYtDlp([
    '--skip-download',
    '--write-info-json',
    '--sleep-requests', '1.5',
    '--retries', '5',
    '--retry-sleep', '5',
    '-o', '%(id)s',
    '-P', tmpDir,
    `https://www.youtube.com/watch?v=${videoId}`,
  ]);

  const infoPath = path.join(tmpDir, `${videoId}.info.json`);
  if (!fs.existsSync(infoPath)) {
    throw new Error(`yt-dlp did not produce ${videoId}.info.json`);
  }
  const info = JSON.parse(fs.readFileSync(infoPath, 'utf-8')) as VideoInfo;

  let captionPath: string | null = null;
  let captionFormat: 'json3' | 'vtt' | null = null;
  let transcriptSource: 'manual' | 'auto' | null = null;
  let captionLang: string | null = null;
  const captionSkipped: string[] = [];
  let rateLimitDetail: string | null = null;

  for (const candidate of captionCandidates(info)) {
    try {
      await runYtDlp([
        '--skip-download',
        // Exactly one of the two, never both: with both, yt-dlp silently
        // prefers the uploaded track whenever the two buckets share a key
        // (plain "en" on a single-track video), which would make the auto
        // fallback re-request the very track that just 429'd.
        candidate.source === 'manual' ? '--write-subs' : '--write-auto-subs',
        '--sub-langs', candidate.lang,
        '--sub-format', 'json3/vtt',
        '--sleep-requests', '1.5',
        '--sleep-subtitles', '2',
        '--retries', '5',
        '--retry-sleep', '10',
        '-o', '%(id)s',
        '-P', tmpDir,
        `https://www.youtube.com/watch?v=${videoId}`,
      ]);
    } catch (err) {
      // Only a caption 429 is per-track. Bot-blocking and a missing
      // impersonation backend hit every request alike, so those still abort.
      if (!(err instanceof CaptionRateLimitedError)) throw err;
      captionSkipped.push(`${candidate.source} "${candidate.lang}"`);
      rateLimitDetail = err.detail;
      continue;
    }

    // yt-dlp names the file <id>.<lang>.<ext>; look for exactly this
    // candidate's file so nothing left by another attempt can be picked up.
    const ext = (['json3', 'vtt'] as const).find((e) =>
      fs.existsSync(path.join(tmpDir, `${videoId}.${candidate.lang}.${e}`))
    );
    if (ext) {
      captionPath = path.join(tmpDir, `${videoId}.${candidate.lang}.${ext}`);
      captionFormat = ext;
      transcriptSource = candidate.source;
      captionLang = candidate.lang;
      break;
    }
  }

  // Every track that was tried 429'd (and none of the rest produced a file):
  // that is a blocked ingest, not a video without captions.
  if (!captionPath && rateLimitDetail !== null) {
    throw new CaptionRateLimitedError(rateLimitDetail, captionSkipped);
  }

  return { info, captionPath, captionFormat, transcriptSource, captionLang, captionSkipped };
}

/** Remove one video's temp files after ingestion. */
export function cleanupVideoFiles(videoId: string, tmpDir: string): void {
  try {
    for (const f of fs.readdirSync(tmpDir)) {
      if (f.startsWith(`${videoId}.`)) {
        fs.unlinkSync(path.join(tmpDir, f));
      }
    }
  } catch {
    // best-effort cleanup
  }
}
