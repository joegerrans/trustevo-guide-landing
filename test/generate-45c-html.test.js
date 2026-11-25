const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { extractGuide } = require('../scripts/generate-45c-html');

const root = path.join(__dirname, '..');
const indexPath = path.join(root, 'public', 'index.html');
const outPath = path.join(root, 'public', '45c.html');

function guideScript(html) {
  const start = html.indexOf('window.TE_GUIDES = ');
  const end = html.indexOf('</script>', start);
  return html.slice(start, end);
}

function mask(html) {
  return html
    .replace(/<title>[^<]*<\/title>\n/, '')
    .replace(/<meta name="description" content="[^"]*">\n(?:<meta property="og:title" content="[^"]*">\n<meta property="og:description" content="[^"]*">\n<meta name="twitter:title" content="[^"]*">\n<meta name="twitter:description" content="[^"]*">\n)?/, '')
    .replace(/<h1>[^<]*<em>[^<]*<\/em><\/h1>/, '')
    .replace(/<div class="sub">[^<]*<\/div>/, '');
}

test('generate-45c-html writes 45c tags and leaves index.html unchanged', () => {
  const before = fs.readFileSync(indexPath);
  execFileSync(process.execPath, [path.join(root, 'scripts', 'generate-45c-html.js')], { cwd: root });
  const after = fs.readFileSync(indexPath);
  assert.deepEqual(after, before);

  const index = before.toString('utf8');
  const html = fs.readFileSync(outPath, 'utf8');
  const guide = extractGuide(index, "'45c'");
  const description = guide.sub + '. A free 16 chapter guide from TrustEvo.';
  assert.equal(description, guide.desc);

  assert.match(html, new RegExp('<title>' + guide.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '</title>'));
  assert.match(html, new RegExp('<meta name="description" content="' + description.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '">'));
  assert.match(html, new RegExp('<meta property="og:title" content="' + guide.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '">'));
  assert.match(html, new RegExp('<meta property="og:description" content="' + description.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '">'));
  assert.match(html, new RegExp('<meta name="twitter:title" content="' + guide.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '">'));
  assert.match(html, new RegExp('<meta name="twitter:description" content="' + description.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '">'));
  assert.match(html, /<h1>The 45%<em>Club<\/em><\/h1>/);
  assert.equal(html.includes('<h1>' + guide.h1 + '</h1>'), true);
  assert.equal(html.includes('<div class="sub">' + guide.sub + '</div>'), true);

  assert.equal((html.match(/<title>/g) || []).length, 1);
  assert.equal((html.match(/<h1>/g) || []).length, 1);
  assert.equal(html.includes('<h1>The Wealth<em>Turning Point</em></h1>'), false);
  assert.equal(html.includes('property="og:title"'), true);
  assert.equal(index.includes('og:title'), false);
  assert.match(index, /<title>The Wealth Turning Point \| TrustEvo<\/title>/);
  assert.equal(guideScript(html), guideScript(index));
  assert.match(html, /function applyGuide\(key\)/);
  assert.match(html, /function guideKey\(hostname, search, stored\)/);
  assert.equal(mask(html), mask(index));
});
