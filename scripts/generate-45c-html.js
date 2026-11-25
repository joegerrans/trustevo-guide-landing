'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const indexPath = path.join(root, 'public', 'index.html');
const outPath = path.join(root, 'public', '45c.html');

function extractGuide(html, key) {
  const marker = key + ': {';
  const start = html.indexOf(marker);
  if (start < 0) throw new Error('Missing TE_GUIDES ' + key);
  let i = html.indexOf('{', start);
  let depth = 0;
  let quote = '';
  for (; i < html.length; i++) {
    const c = html[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        const block = html.slice(start, i + 1);
        return {
          title: field(block, 'title'),
          desc: field(block, 'desc'),
          h1: field(block, 'h1'),
          sub: field(block, 'sub')
        };
      }
    }
  }
  throw new Error('Unterminated TE_GUIDES ' + key);
}

function field(block, name) {
  const match = block.match(new RegExp('(?:^|\\n)\\s*' + name + ": '([^']*)'"));
  if (!match) throw new Error('Missing TE_GUIDES field ' + name);
  return match[1];
}

function replaceOnce(html, re, replacement, label) {
  const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
  const all = html.match(new RegExp(re.source, flags));
  if (!all || all.length !== 1) {
    throw new Error(label + ' matched ' + (all ? all.length : 0) + ' times');
  }
  return html.replace(re, () => replacement);
}

function generate(html) {
  const guide = extractGuide(html, "'45c'");
  const description = guide.sub + '. A free 16 chapter guide from TrustEvo.';
  if (description !== guide.desc) {
    throw new Error("TE_GUIDES['45c'].desc does not match the subtitle description");
  }
  if (/["&<>]/.test(guide.title) || /["&<>]/.test(description)) {
    throw new Error('45c title or description needs HTML escaping; refusing to rewrite copy');
  }

  const scriptStart = html.indexOf('window.TE_GUIDES = ');
  const scriptEnd = html.indexOf('</script>', scriptStart);
  if (scriptStart < 0 || scriptEnd < 0) throw new Error('guide script missing');
  const script = html.slice(scriptStart, scriptEnd);

  let out = html;
  out = replaceOnce(out, /<title>[^<]*<\/title>/, '<title>' + guide.title + '</title>', 'title');
  out = replaceOnce(
    out,
    /<meta name="description" content="[^"]*">/,
    '<meta name="description" content="' + description + '">\n' +
      '<meta property="og:title" content="' + guide.title + '">\n' +
      '<meta property="og:description" content="' + description + '">\n' +
      '<meta name="twitter:title" content="' + guide.title + '">\n' +
      '<meta name="twitter:description" content="' + description + '">',
    'description'
  );
  out = replaceOnce(out, /<h1>[^<]*<em>[^<]*<\/em><\/h1>/, '<h1>' + guide.h1 + '</h1>', 'h1');
  out = replaceOnce(out, /<div class="sub">[^<]*<\/div>/, '<div class="sub">' + guide.sub + '</div>', 'subtitle');

  const outStart = out.indexOf('window.TE_GUIDES = ');
  const outEnd = out.indexOf('</script>', outStart);
  if (out.slice(outStart, outEnd) !== script) throw new Error('guide script changed');
  return out;
}

function main() {
  const html = fs.readFileSync(indexPath, 'utf8');
  fs.writeFileSync(outPath, generate(html));
}

module.exports = { generate, extractGuide, indexPath, outPath };

if (require.main === module) main();
