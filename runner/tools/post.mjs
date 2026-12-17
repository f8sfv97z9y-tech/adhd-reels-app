// Usage: node tools/post.mjs <reel-id> --platform instagram [--mode dry|post] [--force] [--video-url <public https url>]
//   --mode dry   (default) check everything and print the plan. Writes nothing, posts nothing.
//   --mode post  publish the reel as an Instagram Reel, then record it (status.json + vault Posted Log).
//   --force      allow a second Instagram post when posts.instagram already exists. Does NOT skip the status gate.
//   --video-url  fallback if Meta refuses the local (resumable) upload: let Instagram fetch the mp4 from a public URL.
//
// POST GATE (the user's): refuses unless status.json status is `approved-to-post`,
// or `posted` (on another platform) with no posts.instagram yet. Never bypass this.
//
// Route: "Instagram API with Instagram Login" (Business Login for Instagram), host graph.instagram.com, no Facebook Page.
// Scopes: instagram_business_basic + instagram_business_content_publish (+ instagram_business_manage_comments for the first comment).
// Env (.env, see .env.example): IG_USER_ID, IG_ACCESS_TOKEN, optional IG_API_VERSION. Token values are never printed.
// Exit codes: 0 ok, 1 API/validation error, 2 usage, 3 gate refused.
//
// Sources (checked 2026-12-17):
//   Publishing flow, status_code values, 100 posts / 24 h:  https://developers.facebook.com/docs/instagram-platform/content-publishing/
//   Instagram Login host + /me (user_id = IG_ID):            https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/get-started
//   Resumable upload (rupload.facebook.com/ig-api-upload):   https://developers.facebook.com/docs/instagram-platform/content-publishing/resumable-uploads
//     NOTE: that page says resumable upload is "available only for apps that have implemented Facebook Login for Business".
//     Whether an Instagram-Login token is accepted is UNVERIFIED; we try it and, if refused, tell the user to use --video-url.
//   Container params, Reels specs, caption limits:          https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media
//   Comment on media (needs instagram_business_manage_comments): https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/comments
//   Media permalink field:                                   https://developers.facebook.com/docs/instagram-platform/reference/instagram-media
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { loadEnv } from './lib/env.mjs';
import { ROOT, REELS, resolveId, load, setPost } from './lib/queue.mjs';

loadEnv();
const USAGE = 'usage: node tools/post.mjs <reel-id> --platform instagram [--mode dry|post] [--force] [--video-url <url>]';
const args = process.argv.slice(2);
const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const TOKEN = process.env.IG_ACCESS_TOKEN || '';
const IG_USER_ID = process.env.IG_USER_ID || '';
// Host: graph.instagram.com (Instagram-Login tokens) or graph.facebook.com (Unified login / Facebook Login for Business
// system-user tokens, the route new apps get since 2026). Set IG_API_HOST in .env. Verified 2026-12-17: the user's
// Unified-login token reads /<IG_USER_ID> and content_publishing_limit on graph.facebook.com/v21.0.
const HOST = process.env.IG_API_HOST || 'graph.instagram.com';
const FB = HOST === 'graph.facebook.com';
const VER = process.env.IG_API_VERSION || (FB ? 'v21.0' : 'v27.0');
const GRAPH = `https://${HOST}/${VER}`;
const POSTED_LOG = join(ROOT, 'vault', '03 Content', 'Posted Log.md');

const scrub = (s) => (TOKEN ? String(s).split(TOKEN).join('<token>') : String(s));
const die = (msg, code = 1) => { console.error(scrub(msg)); process.exit(code); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- args ----------
const reelArg = args.find((a, i) => !a.startsWith('--') && !['--platform', '--mode', '--video-url'].includes(args[i - 1]));
const platform = opt('--platform');
const mode = opt('--mode') ?? 'dry';
const force = args.includes('--force');
const videoUrl = opt('--video-url');
if (!reelArg || !platform) die(USAGE, 2);
if (platform === 'tiktok') {
  // TikTok: draft upload to the user's inbox via tools/tiktok.mjs (same post gate).
  const rest = args.filter((a, i) => a !== '--platform' && args[i - 1] !== '--platform');
  process.exit(spawnSync('node', [join(ROOT, 'tools', 'tiktok.mjs'), 'upload', ...rest], { stdio: 'inherit' }).status ?? 1);
}
if (platform !== 'instagram') die(`platform "${platform}" not supported yet (only: instagram)\n${USAGE}`, 2);
if (!['dry', 'post'].includes(mode)) die(`--mode must be dry or post\n${USAGE}`, 2);
if (videoUrl && !/^https:\/\//.test(videoUrl)) die('--video-url must be a public https URL', 2);

let id;
try { id = resolveId(reelArg); } catch (e) { die(e.message, 2); }

// ---------- gate ----------
const s = load(id);
const already = s.posts.instagram;
const gateOk = s.status === 'approved-to-post' || (s.status === 'posted' && (!already || force));
if (!gateOk) {
  die(`REFUSED (post gate): ${id} status is "${s.status}". Only "approved-to-post" (or "posted" elsewhere, not yet on Instagram) may be posted.\n` +
      `The user approves at the post gate: node tools/queue.mjs set ${id} approved-to-post`, 3);
}
if (already && !force) {
  die(`REFUSED: ${id} already has posts.instagram (${already.state}${already.url ? ' ' + already.url : ''}, ${already.at}). Use --force to post again.`, 3);
}

// ---------- local checks ----------
const problems = []; // blockers
const warnings = [];
const finalDir = join(REELS, id, 'FINAL');
const mp4 = join(finalDir, `${id}.mp4`);
const capFile = join(finalDir, 'caption.txt');

function parseBlocks(txt) {
  const out = {};
  let cur = null;
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^===\s*(.+?)\s*===\s*$/);
    if (m) { cur = m[1].toUpperCase(); out[cur] = []; continue; }
    if (cur) out[cur].push(line);
  }
  for (const k of Object.keys(out)) out[k] = out[k].join('\n').trim();
  return out;
}

let video = null;
if (!existsSync(mp4)) problems.push(`video missing: ${mp4}`);
else {
  const r = spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', mp4], { encoding: 'utf8' });
  if (r.status !== 0) problems.push(`ffprobe failed: ${(r.stderr || r.error?.message || '').trim()}`);
  else {
    const j = JSON.parse(r.stdout);
    const v = j.streams.find((x) => x.codec_type === 'video');
    const a = j.streams.find((x) => x.codec_type === 'audio');
    video = {
      w: v?.width, h: v?.height, vcodec: v?.codec_name, acodec: a?.codec_name, rate: +(a?.sample_rate ?? 0),
      dur: +j.format.duration, bytes: statSync(mp4).size,
    };
    if (video.w !== 1080 || video.h !== 1920) problems.push(`resolution ${video.w}x${video.h}, need 1080x1920`);
    if (!(video.dur >= 3 && video.dur <= 900)) problems.push(`duration ${video.dur.toFixed(1)} s, Reels API allows 3 s to 15 min`);
    if (video.bytes > 300 * 1024 * 1024) problems.push(`file ${(video.bytes / 1048576).toFixed(1)} MB, max 300 MB`);
    if (!['h264', 'hevc'].includes(video.vcodec)) problems.push(`video codec ${video.vcodec}, need h264 or hevc`);
    if (!a) warnings.push('no audio stream');
    else {
      if (video.acodec !== 'aac') problems.push(`audio codec ${video.acodec}, need aac`);
      if (video.rate > 48000) problems.push(`audio sample rate ${video.rate} Hz, max 48 kHz`);
    }
  }
}

let caption = '', firstComment = '', hook = '';
if (!existsSync(capFile)) problems.push(`caption file missing: ${capFile}`);
else {
  const blocks = parseBlocks(readFileSync(capFile, 'utf8'));
  caption = blocks['INSTAGRAM REELS'] ?? '';
  firstComment = blocks['FIRST COMMENT'] ?? '';
  if (!caption) problems.push('caption.txt has no "=== INSTAGRAM REELS ===" block (or it is empty)');
  hook = caption.split('\n').find((l) => l.trim())?.trim() ?? '';
  const tags = caption.match(/#[\p{L}\p{N}_]+/gu) ?? [];
  const ats = caption.match(/(^|\s)@[\w.]+/g) ?? [];
  if ([...caption].length > 2200) problems.push(`caption ${[...caption].length} chars, max 2200`);
  if (tags.length > 30) problems.push(`caption has ${tags.length} hashtags, max 30`);
  if (ats.length > 20) problems.push(`caption has ${ats.length} @ tags, max 20`);
  if (!firstComment) warnings.push('no "=== FIRST COMMENT ===" block; comment step will be skipped');
}

if (!TOKEN) problems.push('IG_ACCESS_TOKEN missing in .env (docs/platform-setup.md section 1)');
if (!IG_USER_ID) problems.push('IG_USER_ID missing in .env (docs/platform-setup.md section 1)');

// ---------- API helpers ----------
async function api(method, path, params = {}) {
  const url = new URL(GRAPH + path);
  const init = { method };
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('access_token', TOKEN);
  } else {
    init.body = new URLSearchParams({ ...params, access_token: TOKEN });
  }
  let r, body;
  try {
    r = await fetch(url, init);
    body = await r.json().catch(() => ({}));
  } catch (e) { throw new Error(`${method} ${path}: network error ${e.message}`); }
  if (!r.ok || body.error) {
    const e = body.error ?? {};
    const msg = `${method} ${path}: HTTP ${r.status} ${e.type ?? ''} code ${e.code ?? '?'}${e.error_subcode ? '/' + e.error_subcode : ''}: ${e.error_user_msg || e.message || JSON.stringify(body).slice(0, 300)}`;
    const err = new Error(scrub(msg)); err.code = e.code; throw err;
  }
  return body;
}

// ---------- dry ----------
const kb = (n) => `${(n / 1048576).toFixed(1)} MB`;
function plan() {
  console.log(`\nReel      ${id}  (status ${s.status}${already ? `, instagram already ${already.state}, --force` : ''})`);
  if (video) console.log(`Video     ${mp4.replace(ROOT + '/', '')}  ${video.w}x${video.h} ${video.vcodec}/${video.acodec} ${video.dur.toFixed(1)} s ${kb(video.bytes)}`);
  console.log(`Hook      ${hook || '-'}`);
  console.log(`Caption   ${[...caption].length} chars, ${(caption.match(/#[\p{L}\p{N}_]+/gu) ?? []).length} hashtags`);
  console.log(`Comment   ${firstComment ? firstComment.split('\n')[0] : '- (skip)'}`);
  console.log(`Account   IG_USER_ID ${IG_USER_ID ? 'set' : 'MISSING'}, IG_ACCESS_TOKEN ${TOKEN ? 'set' : 'MISSING'}, API ${GRAPH}`);
  console.log('\nPlan (--mode post):');
  if (videoUrl) console.log(`  1. POST /${IG_USER_ID || '<IG_USER_ID>'}/media  media_type=REELS video_url=<given> caption share_to_feed=true`);
  else {
    console.log(`  1. POST /${IG_USER_ID || '<IG_USER_ID>'}/media  media_type=REELS upload_type=resumable caption share_to_feed=true`);
    console.log(`  2. POST rupload.facebook.com/ig-api-upload/${VER}/<container>  (${video ? video.bytes : '?'} bytes, offset 0)`);
  }
  console.log('  3. poll status_code every 15 s until FINISHED (max 10 min)');
  console.log(`  4. POST /${IG_USER_ID || '<IG_USER_ID>'}/media_publish creation_id=<container>, then GET permalink`);
  console.log(`  5. status.json posts.instagram=live, append row to vault/03 Content/Posted Log.md`);
  console.log(`  6. ${firstComment ? 'POST /<media>/comments (first comment; skipped with a warning if refused)' : 'no first comment'}`);
}

async function checkAccount() {
  if (!TOKEN) return;
  try {
    const me = FB
      ? await api('GET', `/${IG_USER_ID}`, { fields: 'id,username' }).then((x) => ({ ...x, user_id: x.id, account_type: 'via graph.facebook.com' }))
      : await api('GET', '/me', { fields: 'user_id,username,account_type' });
    console.log(`API       /me ok: @${me.username} (${me.account_type ?? 'type ?'}), user_id ${me.user_id === IG_USER_ID ? 'matches IG_USER_ID' : 'DIFFERS from IG_USER_ID'}`);
    if (IG_USER_ID && me.user_id && me.user_id !== IG_USER_ID) problems.push(`IG_USER_ID does not match /me user_id (${me.user_id}); put that value in .env`);
  } catch (e) { problems.push(`token check failed: ${e.message}`); return; }
  if (!IG_USER_ID) return;
  try {
    const q = await api('GET', `/${IG_USER_ID}/content_publishing_limit`, { fields: 'quota_usage,config' });
    const d = q.data?.[0];
    if (d) console.log(`API       publishing quota used ${d.quota_usage ?? '?'} of ${d.config?.quota_total ?? '?'} (rolling 24 h)`);
  } catch (e) { warnings.push(`could not read content_publishing_limit: ${e.message}`); }
}

function report() {
  for (const w of warnings) console.log(`WARN      ${w}`);
  for (const p of problems) console.log(`BLOCKER   ${p}`);
}

// ---------- post ----------
function appendPostedLog(mediaId, url) {
  if (!existsSync(POSTED_LOG)) { console.warn(`WARN Posted Log not found at ${POSTED_LOG}; add the row by hand.`); return; }
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const cell = (x) => String(x).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const row = `| ${date} | ${id} | instagram | ${cell(url ? `${mediaId} ${url}` : mediaId)} | ${cell(hook)} | | | | |`;
  const lines = readFileSync(POSTED_LOG, 'utf8').split('\n');
  const hdr = lines.findIndex((l) => /^\|\s*Date\s*\|\s*Reel\s*\|/.test(l));
  if (hdr < 0) { console.warn('WARN Posted Log table header not found; add the row by hand:\n' + row); return; }
  let last = hdr;
  while (last + 1 < lines.length && lines[last + 1].trim().startsWith('|')) last++;
  lines.splice(last + 1, 0, row);
  writeFileSync(POSTED_LOG, lines.join('\n'));
  console.log('Posted Log row added.');
}

async function upload(containerId, uri) {
  const target = uri || `https://rupload.facebook.com/ig-api-upload/${VER}/${containerId}`;
  const bytes = readFileSync(mp4);
  let r, text;
  try {
    r = await fetch(target, {
      method: 'POST',
      headers: { Authorization: `OAuth ${TOKEN}`, offset: '0', file_size: String(bytes.length) },
      body: bytes,
    });
    text = await r.text();
  } catch (e) { throw new Error(`upload network error: ${e.message}`); }
  let j = {}; try { j = JSON.parse(text); } catch {}
  if (!r.ok || j.success === false || j.error || j.debug_info) {
    throw new Error(scrub(`upload refused: HTTP ${r.status} ${text.slice(0, 400)}`));
  }
}

async function waitFinished(containerId) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < 10 * 60 * 1000) {
    const c = await api('GET', `/${containerId}`, { fields: 'status_code,status' });
    if (c.status_code !== last) { console.log(`  container ${c.status_code}${c.status ? ' (' + c.status + ')' : ''}`); last = c.status_code; }
    if (c.status_code === 'FINISHED') return;
    if (c.status_code === 'ERROR' || c.status_code === 'EXPIRED') throw new Error(`container ${c.status_code}: ${c.status ?? 'no details'}`);
    await sleep(15000);
  }
  throw new Error('timed out after 10 min waiting for status FINISHED (container may still finish; it expires after 24 h)');
}

async function post() {
  console.log(`\nPosting ${id} to Instagram...`);
  const params = { media_type: 'REELS', caption, share_to_feed: 'true' };
  if (videoUrl) params.video_url = videoUrl; else params.upload_type = 'resumable';
  const c = await api('POST', `/${IG_USER_ID}/media`, params);
  console.log(`  container ${c.id} created`);
  if (!videoUrl) {
    try { await upload(c.id, c.uri); }
    catch (e) {
      throw new Error(`${e.message}\n\nThe local (resumable) upload was refused. Meta documents it only for Facebook Login for Business apps.\n` +
        'Fallback (free): serve the file at a temporary public https URL and run again with --video-url <url>.\n' +
        'See docs/platform-setup.md section 1, "If the upload is refused".');
    }
    console.log(`  uploaded ${kb(video.bytes)}`);
  }
  await waitFinished(c.id);
  const pub = await api('POST', `/${IG_USER_ID}/media_publish`, { creation_id: c.id });
  const mediaId = pub.id;
  console.log(`  published, media id ${mediaId}`);
  let url = '';
  try { url = (await api('GET', `/${mediaId}`, { fields: 'permalink' })).permalink ?? ''; }
  catch (e) { console.warn(`WARN could not read permalink: ${e.message}`); }
  setPost(id, 'instagram', 'live', { id: mediaId, ...(url ? { url } : {}) });
  console.log(`  status.json: posts.instagram live ${url}`);
  appendPostedLog(mediaId, url);
  if (firstComment) {
    try { await api('POST', `/${mediaId}/comments`, { message: firstComment }); console.log('  first comment posted'); }
    catch (e) { console.warn(`WARN first comment skipped (needs scope instagram_business_manage_comments): ${e.message}`); }
  }
  console.log(`\nDone: ${url || mediaId}`);
}

// ---------- main ----------
await checkAccount();
plan();
report();
if (mode === 'dry') {
  console.log(problems.length ? `\nDRY RUN: ${problems.length} blocker(s). Nothing was written.` : '\nDRY RUN: all checks passed. Nothing was written.');
  process.exit(problems.length ? 1 : 0);
}
if (problems.length) die(`\nNot posting: ${problems.length} blocker(s) above.`, 1);
try { await post(); } catch (e) { die(`\nERROR ${e.message}`, 1); }
