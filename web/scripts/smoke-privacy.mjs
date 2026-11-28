#!/usr/bin/env node
/**
 * Privacy-policy drift smoke (no network).
 * Run from repo root: node web/scripts/smoke-privacy.mjs
 *
 * The /privacy page (web/app/privacy/page.tsx) is hand-written JSX, so it can drift from
 * the policy text. This asserts it still says exactly what web/content/PRIVACY.md says
 * (the markdown copy that tracks root PRIVACY.md), and that every non-loopback
 * extension host_permission is disclosed in the policy.
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(webRoot, '..');

const page = fs.readFileSync(path.join(webRoot, 'app/privacy/page.tsx'), 'utf8');
const md = fs.readFileSync(path.join(webRoot, 'content/PRIVACY.md'), 'utf8');

/** Reduce to lowercase alphanumerics so markup differences (JSX vs markdown) do not matter. */
function squash(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&[a-z]+;/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function pageText(src) {
  const art = src.match(/<article className="legal-article">([\s\S]*?)<\/article>/);
  assert(art, 'privacy page: <article className="legal-article"> not found');
  return art[1]
    .replace(/<p className="muted"[\s\S]*?<\/p>/, '') // "← Home" link
    .replace(/\{' '\}/g, ' ')
    .replace(/<[^>]+>/g, ' ');
}

function mdText(src) {
  return src
    .replace(/^\s*(?:\d+\.|[-*])\s+/gm, '') // list markers
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'); // links -> text
}

// 1. Page text == markdown text.
const a = squash(pageText(page));
const b = squash(mdText(md));
if (a !== b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  assert.fail(
    `privacy page and web/content/PRIVACY.md differ near: page="${a.slice(i - 30, i + 60)}" md="${b.slice(i - 30, i + 60)}"`
  );
}

// 1b. Root PRIVACY.md (canonical) matches the web copy; only doc links differ (absolute on the site).
const rootMd = fs.readFileSync(path.join(repoRoot, 'PRIVACY.md'), 'utf8');
const siteLinks = (t) =>
  t.replace(/\]\(https:\/\/github\.com\/shaiss\/CannabisSage\/blob\/main\/docs\//g, '](docs/');
assert.strictEqual(siteLinks(md), rootMd, 'web/content/PRIVACY.md differs from root PRIVACY.md');

// 1c. Disclosures that must not regress.
for (const needle of [
  'csi_category_medians:<host>',
  'csi_soft_unlock_dismissed',
  'csi_api_base',
  'purchaser email',
  '**Vercel**',
  '**Neon**',
  '## Retention and deletion'
]) {
  assert(md.includes(needle), `policy missing disclosure: ${needle}`);
}
assert(!/fallback/i.test(md) && !/fallback/i.test(pageText(page)), 'policy must not claim a vercel.app "fallback"');

// 2. Date is a single, matching, non-stale value.
const mdDate = md.match(/\*\*Last updated:\*\*\s*([A-Z][a-z]+ \d{1,2}, \d{4})/);
assert(mdDate, 'markdown Last updated date missing');
assert(page.includes(`<strong>Last updated:</strong> ${mdDate[1]}`), 'page Last updated != markdown');

// 3. Every non-loopback host_permission is disclosed in the policy permissions table.
const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'extension/manifest.json'), 'utf8'));
const loopback = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::)/i;
for (const host of manifest.host_permissions || []) {
  if (loopback.test(host)) continue; // dev-only entries are not a policy row
  assert(md.includes(`\`${host}\``), `markdown policy missing host_permission ${host}`);
  assert(page.includes(`<code>${host}</code>`), `privacy page missing host_permission ${host}`);
}
for (const host of manifest.optional_host_permissions || []) {
  assert(md.includes(`\`${host}\``), `markdown policy missing optional host ${host}`);
  assert(page.includes(`<code>${host}</code>`), `privacy page missing optional host ${host}`);
}

// 4. The permissions table must not list a localhost host as a permission row.
assert(!/\|\s*`https?:\/\/localhost[^`]*`\s*(\(|\|)/i.test(md), 'policy table lists a localhost row');
assert(!/<td>\s*<code>https?:\/\/localhost[^<]*<\/code>\s*\(unpacked/i.test(page), 'page table lists a localhost row');

// 5. Stale values from the Sept 20 / Oct 16 copies must not return.
for (const stale of ['September 20, 2026', 'October 16, 2026']) {
  assert(!page.includes(stale) && !md.includes(stale), `stale policy date ${stale}`);
}

console.log('smoke-privacy: ok');
