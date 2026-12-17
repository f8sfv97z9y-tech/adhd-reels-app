// Reel queue: reels/<id>/status.json is the single source of truth for each reel.
// Fields added on top of the reel-run ones (id, concept, step, passes, flags):
//   status  one of STATUSES          legal  'tagged' | 'none' (info only; the user sees it at the post gate)
//   posts   { tiktok|instagram|facebook|youtube: { state: 'draft'|'private'|'live', id, url, at } }
//   history [{ at, status, note }]
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const REELS = join(ROOT, 'reels');

// Order = pipeline order. Gates (user): scripted -> script-ok, qa-passed -> approved-to-post.
export const STATUSES = [
  'concept',          // reel folder made from a concept the agent picked
  'scripted',         // GATE 1: waiting for the user's script verdict
  'script-ok',        // user said the script works
  'waiting-audio',    // voice not made yet (API quota or manual)
  'voiced',           // audio + timing.json exist
  'rendered',         // out/reel.mp4 (+ sfx) exists
  'qa-passed',        // GATE 2: waiting for the user's pre-post review (audio, visual, caption together)
  'approved-to-post', // user said post it
  'posted',           // live on at least one platform
];
export const SIDE = ['needs-fix', 'flagged', 'rejected']; // needs-fix: user comment to apply, then back to the gate
export const ALL = [...STATUSES, ...SIDE];
export const PLATFORMS = ['tiktok', 'instagram', 'facebook', 'youtube'];

const now = () => new Date().toISOString().slice(0, 16).replace('T', ' ');

export function reelIds() {
  return readdirSync(REELS).filter((d) => /^\d{3}-/.test(d) && existsSync(join(REELS, d, 'status.json'))).sort();
}

export function resolveId(q) {
  const ids = reelIds();
  const hit = ids.filter((id) => id === q || id.startsWith(q.padStart(3, '0') + '-') || id.startsWith(q));
  if (hit.length !== 1) throw new Error(`reel "${q}" matches ${hit.length} reels`);
  return hit[0];
}

export function load(id) {
  const s = JSON.parse(readFileSync(join(REELS, id, 'status.json'), 'utf8'));
  s.posts ??= {};
  s.history ??= [];
  s.flags ??= [];
  s.legal ??= s.flags.some((f) => /LEGAL/i.test(f)) ? 'tagged' : 'none';
  return s;
}

export function save(s) {
  writeFileSync(join(REELS, s.id, 'status.json'), JSON.stringify(s, null, 1) + '\n');
}

export function setStatus(id, status, note = '') {
  if (!ALL.includes(status)) throw new Error(`unknown status "${status}" (use: ${ALL.join(', ')})`);
  const s = load(id);
  s.status = status;
  s.history.push({ at: now(), status, ...(note ? { note } : {}) });
  save(s);
  return s;
}

export function setPost(id, platform, state, extra = {}) {
  if (!PLATFORMS.includes(platform)) throw new Error(`unknown platform "${platform}"`);
  const s = load(id);
  s.posts[platform] = { state, ...extra, at: now() };
  if (state === 'live' && s.status !== 'posted') {
    s.status = 'posted';
    s.history.push({ at: now(), status: 'posted', note: platform });
  }
  save(s);
  return s;
}

export function all() {
  return reelIds().map(load);
}
