#!/usr/bin/env node
/**
 * Weekly conference check. Run by .github/workflows/weekly-check.yml.
 *
 *   node scripts/check-events.mjs
 *
 * Reads  data/events.json
 * Writes data/verification.json  (always — this is what drives "Last checked")
 * Writes data/events.json        (only for the changes it is allowed to apply)
 *
 * What gets applied automatically, and what does not:
 *
 *   APPLY_NEW=true    newly discovered events are appended, marked as
 *                     unreviewed. Additive only — nothing existing is touched.
 *                     On by default: a missing event is a worse failure than
 *                     an extra one you delete in the pull request.
 *
 *   APPLY_DATES=true  date and cost changes to existing events are written in.
 *                     OFF by default. A wrong date here is one somebody books
 *                     non-refundable travel against, and the checker will
 *                     sometimes trust an aggregator over the organiser.
 *
 * Either way the workflow opens a pull request rather than pushing to main,
 * so nothing reaches the site without somebody looking at the diff.
 */

import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { verifyEvents, discoverEvents, priorityTargets } from '../lib/check.mjs';

const log = m => console.log(m);

const CAP          = Number(process.env.CHECK_CAP || 24);
const SKIP_DISCOVER= process.env.SKIP_DISCOVERY === 'true';
const APPLY_NEW    = process.env.APPLY_NEW !== 'false';   // default on
const APPLY_DATES  = process.env.APPLY_DATES === 'true';  // default off

const db = JSON.parse(await readFile('data/events.json', 'utf8'));
const events = db.events;
log(`Loaded ${events.length} events.`);

/* ---------------- verify ---------------- */
const targets = priorityTargets(events, CAP);
log(`Verifying ${targets.length} priority events…\n`);
const results = await verifyEvents(targets, { batchSize: 1, onProgress: log });

/* ---------------- discover ---------------- */
let found = [];
if (!SKIP_DISCOVER) {
  log('\nSweeping directories for new events…');
  try {
    found = await discoverEvents(events);
    found.forEach(f => log(`  + ${f.name} — ${f.dates} — ${f.location}`));
    if (!found.length) log('  none beyond what is already tracked');
  } catch (err) {
    log(`  × discovery failed: ${err.message}`);
  }
}

/* ---------------- apply ---------------- */
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const existing = new Set(events.map(e => norm(e.n)));
const nextId = () => {
  const n = events.reduce((m, e) => Math.max(m, Number(String(e.id).slice(1)) || 0), 0);
  return 'e' + (n + 1);
};

const applied = { added: [], updated: [] };

if (APPLY_NEW && found.length) {
  for (const f of found) {
    if (!f.name || existing.has(norm(f.name))) continue;
    const e = {
      id: nextId(),
      n: f.name,
      s: /^\d{4}-\d{2}-\d{2}$/.test(f.startDate || '') ? f.startDate : null,
      e: /^\d{4}-\d{2}-\d{2}$/.test(f.endDate || '') ? f.endDate : null,
      d: f.dates || 'Dates not published',
      c: f.location || 'Location not published',
      cost: f.cost || 'Not published',
      // New arrivals land as reference tier with unconfirmed dates. Promote
      // them by hand once you have read the agenda and decided they matter.
      cat: ({ na: 'narail', europe: 'europe', row: 'row' })[f.region] || 'narail',
      t: 3,
      st: 'tbc',
      u: /^https?:\/\//.test(f.url || '') ? f.url : null,
      note: (f.relevance || 'Found by the automated sweep.') +
            ' — ADDED AUTOMATICALLY, NOT YET REVIEWED. Confirm dates, cost and category on the organiser site, then set the relevance tier.',
      needsReview: true,
      addedAt: new Date().toISOString().slice(0, 10)
    };
    events.push(e);
    existing.add(norm(f.name));
    applied.added.push(e.n);
  }
}

if (APPLY_DATES) {
  for (const r of results) {
    if (r.status !== 'changed') continue;
    const e = events.find(x => x.id === r.id);
    if (!e) continue;
    const before = { d: e.d, cost: e.cost };
    if (r.dates) { e.d = r.dates; e.s = null; e.e = null; e.st = 'tbc'; }
    if (r.cost)  e.cost = r.cost;
    e.note = e.note.replace(/ — DATE UPDATED AUTOMATICALLY[^.]*\./g, '') +
      ` — DATE UPDATED AUTOMATICALLY on ${new Date().toISOString().slice(0,10)}; sort dates cleared, re-enter them by hand.`;
    applied.updated.push(`${e.n}: ${before.d} → ${e.d}`);
  }
}

/* ---------------- write ---------------- */
const summary = {
  checked: results.length,
  unchanged: results.filter(r => r.status === 'same').length,
  changed:   results.filter(r => r.status === 'changed').length,
  unclear:   results.filter(r => r.status === 'unclear').length,
  errors:    results.filter(r => r.status === 'error').length,
  newCandidates: found.length,
  autoAdded: applied.added.length,
  autoUpdated: applied.updated.length
};

await writeFile('data/verification.json', JSON.stringify({
  checkedAt: new Date().toISOString(),
  model: process.env.CLAUDE_MODEL || 'claude-sonnet-4-6',
  applyNew: APPLY_NEW, applyDates: APPLY_DATES,
  summary, results, newCandidates: found, applied
}, null, 2) + '\n');

if (applied.added.length || applied.updated.length) {
  db.refreshedAt = new Date().toISOString().slice(0, 10);
  await writeFile('data/events.json', JSON.stringify(db, null, 2) + '\n');
  log(`\nevents.json updated: ${applied.added.length} added, ${applied.updated.length} changed.`);
}

log(`\n${summary.checked} checked · ${summary.changed} changed · ${summary.unclear} unclear · ` +
    `${found.length} found · ${summary.autoAdded} auto-added`);

const worthReview = summary.changed || summary.unclear || found.length;
if (process.env.GITHUB_OUTPUT) {
  const headline = worthReview
    ? `${summary.autoAdded} added, ${summary.changed} changed, ${summary.unclear} unclear`
    : 'no changes detected';
  await appendFile(process.env.GITHUB_OUTPUT,
    `changes=${Boolean(worthReview)}\nheadline=${headline}\n`);
}

if (summary.errors && summary.errors === results.length) {
  console.error('Every lookup failed. Check ANTHROPIC_API_KEY and the model name.');
  process.exit(1);
}
