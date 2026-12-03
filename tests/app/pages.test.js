const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const JS = path.join(__dirname, '../../app/public/js');

/**
 * The text a call's own argument list holds, without anything nested inside ( [ { or strings.
 * `a.append(x, c ? el('p', { b: y ? 1 : null }) : null)` → "x, c ? el : null"
 */
function topLevelArgs(src, open) {
  let depth = 0;
  let out = '';
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) j += src[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) {
      depth--;
      if (depth === 0) return out;
    } else if (depth === 1) out += ch;
  }
  return out;
}

test('page scripts never hand a maybe-null child to append/replaceChildren (the browser prints it as "null")', () => {
  const bad = [];
  for (const file of fs.readdirSync(JS).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(JS, file), 'utf8');
    for (const m of src.matchAll(/\.(?:append|prepend|replaceChildren|before|after)\(/g)) {
      const args = topLevelArgs(src, m.index + m[0].length - 1);
      if (/:\s*(?:null|undefined)\b/.test(args)) bad.push(`${file}:${src.slice(0, m.index).split('\n').length}`);
    }
  }
  assert.deepEqual(bad, [], 'use App.el (which skips null) or append conditionally');
});
