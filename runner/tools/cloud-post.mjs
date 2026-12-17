// Cloud runner: posts each scheduled reel once its time (schedule.json, UTC) has passed.
// Usage: node tools/cloud-post.mjs [--dry]   (run from runner/)
// Rules: only reels with status approved-to-post and no posts.instagram; posts at most 1 reel per run;
// skips slots older than 8 h (reports them as MISSED, exit 1). Instagram refuses direct upload for this token,
// so it fetches the mp4 from the GitHub Pages URL of this repo (checked with HEAD first).
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from './lib/queue.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.PAGES_BASE || 'https://f8sfv97z9y-tech.github.io/adhd-reels-app/runner';
const dry = process.argv.includes('--dry');
const sched = JSON.parse(readFileSync(join(ROOT, 'schedule.json'), 'utf8'));
const now = Date.now();
let missed = 0, failed = 0, posted = 0;
for (const { id, at } of sched) {
  const t = Date.parse(at), s = load(id);
  if (s.posts.instagram) continue;
  if (now < t) { console.log(`${id}: not due until ${at}`); continue; }
  if (s.status !== 'approved-to-post') { console.log(`${id}: status ${s.status}, skipped`); continue; }
  if (now - t > 8 * 3600e3) { console.log(`${id}: MISSED slot ${at} (over 8 h ago), not posting`); missed++; continue; }
  if (posted >= 1) { console.log(`${id}: due, will post next run`); continue; }
  const url = `${BASE}/reels/${id}/FINAL/${id}.mp4`;
  const head = await fetch(url, { method: 'HEAD' }).catch(() => null);
  if (!head?.ok) { console.log(`${id}: video URL not served yet (${head?.status ?? 'network'}), retry next run`); failed++; continue; }
  console.log(`${id}: posting (${dry ? 'dry' : 'LIVE'})`);
  const r = spawnSync('node', [join(ROOT, 'tools', 'post.mjs'), id, '--platform', 'instagram', '--mode', dry ? 'dry' : 'post', '--video-url', url], { stdio: 'inherit', cwd: ROOT });
  if (r.status !== 0) { failed++; console.log(`${id}: post.mjs exit ${r.status}`); } else posted++;
}
console.log(`done: posted ${posted}, failed ${failed}, missed ${missed}`);
process.exit(failed || missed ? 1 : 0);
