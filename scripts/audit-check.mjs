#!/usr/bin/env node
/**
 * Audit des dépendances de production avec liste d'exceptions justifiées.
 *
 * Usage : node scripts/audit-check.mjs <dossier du package>
 *
 * Lance `npm audit --omit=dev --json` dans le dossier donné et échoue (exit 1)
 * sur toute vulnérabilité haute ou critique, SAUF les avis listés un par un
 * (par identifiant GHSA, pas par paquet) dans `<dossier>/audit-allowlist.json`.
 *
 * Règles de la liste :
 *   - chaque entrée donne `id` (GHSA), `package`, `reason` et `expires`
 *     (AAAA-MM-JJ) ; une entrée sans raison ou expirée est ignorée, donc l'avis
 *     refait échouer la CI à l'échéance et force une nouvelle revue ;
 *   - un nouvel avis sur le même paquet n'est PAS couvert : il échoue ;
 *   - une entrée devenue inutile (avis corrigé) est signalée pour être retirée.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FAIL_LEVELS = new Set(['high', 'critical']);
const dir = path.resolve(process.argv[2] || '.');
const allowlistPath = path.join(dir, 'audit-allowlist.json');

const today = new Date().toISOString().slice(0, 10);
let allowlist = [];
if (fs.existsSync(allowlistPath)) {
  allowlist = JSON.parse(fs.readFileSync(allowlistPath, 'utf8')).advisories || [];
}
const active = new Map();
for (const entry of allowlist) {
  if (!entry.id || !entry.package || !entry.reason || !entry.expires) {
    console.log(`::warning::Entrée d'allowlist incomplète ignorée : ${JSON.stringify(entry)}`);
    continue;
  }
  if (entry.expires < today) {
    console.log(`::warning::Exception ${entry.id} (${entry.package}) expirée le ${entry.expires} : revoir la vulnérabilité.`);
    continue;
  }
  active.set(entry.id.toUpperCase(), entry);
}

const run = spawnSync('npm', ['audit', '--omit=dev', '--json'], {
  cwd: dir,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
let report;
try {
  report = JSON.parse(run.stdout);
} catch {
  console.error(`::error::npm audit n'a pas renvoyé de JSON lisible dans ${dir}`);
  console.error(run.stderr);
  process.exit(1);
}
if (report.error) {
  console.error(`::error::npm audit a échoué : ${JSON.stringify(report.error)}`);
  process.exit(1);
}

const blocking = [];
const allowed = [];
const seen = new Set();
for (const vuln of Object.values(report.vulnerabilities || {})) {
  for (const via of vuln.via || []) {
    if (typeof via !== 'object' || !FAIL_LEVELS.has(via.severity)) continue;
    const id = String(via.url || '').split('/').pop().toUpperCase();
    const key = `${id}:${via.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = active.get(id);
    if (entry && entry.package === via.name) {
      allowed.push({ id, name: via.name, severity: via.severity, reason: entry.reason, expires: entry.expires });
    } else {
      blocking.push({ id, name: via.name, severity: via.severity, title: via.title, url: via.url });
    }
  }
}

for (const a of allowed) {
  console.log(`exception  ${a.severity.padEnd(8)} ${a.name} ${a.id} (jusqu'au ${a.expires}) : ${a.reason}`);
}
const matched = new Set(allowed.map((a) => a.id));
for (const id of active.keys()) {
  if (!matched.has(id)) console.log(`::notice::Exception ${id} inutile : l'avis n'apparaît plus, la retirer de ${allowlistPath}.`);
}
if (blocking.length) {
  for (const b of blocking) {
    console.error(`::error::${b.severity} ${b.name} ${b.id} : ${b.title} ${b.url}`);
  }
  process.exit(1);
}
console.log(`Audit OK (${dir}) : aucune vulnérabilité haute ou critique hors exceptions justifiées.`);
