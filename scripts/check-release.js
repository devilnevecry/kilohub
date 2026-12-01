#!/usr/bin/env node
'use strict';
/* Release gate:
 * - LICENSE must be an intact MIT text with a real "Copyright (c) <year> <holder>"
 *   line and no placeholder brackets/markers (Latin and Cyrillic alphabets);
 * - package.json must declare exactly "license": "MIT";
 * - CHANGELOG must not link to a repository that package.json does not declare.
 * NK_RELEASE_ROOT lets tests point the gate at a temporary fixture.
 */
const fs = require('fs');
const path = require('path');

const PKG_ROOT = process.env.NK_RELEASE_ROOT
  ? path.resolve(process.env.NK_RELEASE_ROOT)
  : path.resolve(__dirname, '..');
const ROOT = fs.existsSync(path.join(PKG_ROOT, 'LICENSE')) ? PKG_ROOT : path.resolve(PKG_ROOT, '..');
const pkgPath = fs.existsSync(path.join(PKG_ROOT, 'package.json'))
  ? path.join(PKG_ROOT, 'package.json')
  : path.join(ROOT, 'app', 'package.json');
const licenseText = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

const problems = [];

// 1) Placeholder brackets: square or angle, Latin or Cyrillic content.
const brackets = ['[', ']', '<', '>'].filter(ch => licenseText.includes(ch));
if (brackets.length) {
  problems.push('LICENSE содержит квадратные/угловые скобки: ' + brackets.join(' '));
}

// 2) Placeholder marker words in both alphabets.
const markers = licenseText.match(/YOUR\s+NAME|ВПИШИ|TODO/gi);
if (markers) {
  problems.push('LICENSE содержит плейсхолдер: ' + [...new Set(markers)].join(', '));
}

// 3) A real copyright line with a non-empty holder.
const copyright = licenseText.match(/^Copyright\s+\(c\)\s+(\d{4})\s+(.+?)\s*$/m);
if (!copyright) {
  problems.push('LICENSE: нет строки "Copyright (c) <год> <держатель>"');
} else if (!copyright[2] || !copyright[2].trim()) {
  problems.push('LICENSE: пустой держатель в строке Copyright');
}

// 4) The MIT body must not be truncated or rewritten.
if (!/Permission is hereby granted/i.test(licenseText)) {
  problems.push('LICENSE: текст MIT изменён или обрезан (нет "Permission is hereby granted")');
}

// 5) package.json license must be exactly MIT.
if (pkg.license !== 'MIT') {
  problems.push('package.json: license должен быть "MIT", найдено: ' + JSON.stringify(pkg.license));
}

// 6) CHANGELOG links must match the declared repository (or be absent).
const urls = changelog.match(/https?:\/\/[^\s)\]]+/g) || [];
for (const u of urls) {
  if (/github\.com\//i.test(u)) {
    const repoUrl = pkg.repository && typeof pkg.repository === 'object' ? pkg.repository.url : pkg.repository;
    if (!repoUrl || String(u).replace(/\/$/, '').toLowerCase() !== String(repoUrl).replace(/\/$/, '').toLowerCase()) {
      problems.push('CHANGELOG: ссылка ' + u + ' не совпадает с repository.url в package.json');
    }
  }
}

if (problems.length) {
  for (const p of problems) console.log('check:release FAIL: ' + p);
  process.exit(1);
}
console.log('check:release OK: MIT text and copyright holder present, package.json license is MIT, CHANGELOG links consistent');
