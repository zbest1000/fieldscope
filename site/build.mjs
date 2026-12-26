// Builds the website into site/dist, and the GitHub wiki into site/dist-wiki,
// from the same Markdown in docs/wiki. Fails on any broken internal link.
import fs from 'node:fs';
import path from 'node:path';
import { Marked } from 'marked';

const here = import.meta.dirname;
const src = path.join(here, '../docs/wiki');
const images = path.join(here, '../docs/images');
const dist = path.join(here, 'dist');
const wiki = path.join(here, 'dist-wiki');
for (const d of [dist, wiki]) fs.rmSync(d, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, 'docs'), { recursive: true });
fs.mkdirSync(wiki, { recursive: true });

const slug = (s) => s.toLowerCase().replace(/<[^>]+>|&\w+;/g, '').replace(/[^\w\- ]/g, '').trim().replace(/ /g, '-');
const pages = fs.readdirSync(src).filter((f) => f.endsWith('.md'));
const text = Object.fromEntries(pages.map((f) => [f, fs.readFileSync(path.join(src, f), 'utf8')]));
const anchors = Object.fromEntries(pages.map((f) => [f, new Set([...text[f].matchAll(/^#+ (.+)$/gm)].map((m) => slug(m[1])))]));

// ---- link check (wiki pages and README) ----
const errors = [];
function check(name, body, base) {
  for (const [, target] of body.matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
    const [file, hash] = target.split('#');
    if (file && !fs.existsSync(path.join(base, file))) errors.push(`${name}: missing ${target}`);
    const page = file ? path.basename(file) : name;
    if (hash && !anchors[page]?.has(hash)) errors.push(`${name}: no heading for ${target}`);
  }
}
for (const f of pages) check(f, text[f], src);
check('README.md', fs.readFileSync(path.join(here, '../README.md'), 'utf8'), path.join(here, '..'));
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}

// ---- wiki: page links lose their .md, images sit beside the pages ----
for (const f of pages) {
  fs.writeFileSync(path.join(wiki, f), text[f]
    .replace(/\]\(([\w-]+)\.md(#[\w-]+)?\)/g, ']($1$2)')
    .replaceAll('](../images/', '](images/'));
}
fs.cpSync(images, path.join(wiki, 'images'), { recursive: true });

// ---- website ----
const out = (f) => (f === 'Home.md' ? 'index.html' : f.replace('.md', '.html').toLowerCase());
const marked = new Marked({
  renderer: {
    heading({ tokens, depth }) {
      const html = this.parser.parseInline(tokens);
      return `<h${depth} id="${slug(html)}">${html}</h${depth}>\n`;
    },
  },
});
const render = (md) => marked.parse(md)
  .replace(/href="([\w-]+\.md)(#[\w-]+)?"/g, (_, f, h = '') => `href="${out(f)}${h}"`)
  .replace(/<table>/g, '<div class="table"><table>').replace(/<\/table>/g, '</table></div>');

const landing = fs.readFileSync(path.join(here, 'index.html'), 'utf8');
const up = (html) => html.replace(/href="(?!https?:)([^"]*)"/g, 'href="../$1"');
const header = up(landing.match(/<header[\s\S]*?<\/header>/)[0]);
const footer = up(landing.match(/<footer[\s\S]*?<\/footer>/)[0]);
const nav = render(text['_Sidebar.md']);

for (const f of pages.filter((p) => !p.startsWith('_'))) {
  const title = text[f].match(/^# (.+)$/m)[1];
  const side = nav.replaceAll(`href="${out(f)}"`, `href="${out(f)}" aria-current="page"`);
  fs.writeFileSync(path.join(dist, 'docs', out(f)), `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${title === 'Fieldscope documentation' ? title : `${title} - Fieldscope`}</title>
<link rel="icon" href="../icon.svg">
<link rel="stylesheet" href="../style.css">
</head>
<body>
${header}
<div class="wrap docs">
<nav class="side" aria-label="Documentation"><details open><summary>Contents</summary><div class="nav">${side}</div></details></nav>
<main class="doc">
${render(text[f])}<p><a href="https://github.com/zbest1000/fieldscope/edit/main/docs/wiki/${f}">Edit this page</a></p>
</main>
</div>
${footer}
<script>if (matchMedia('(max-width:820px)').matches) document.querySelector('.side details').open = false</script>
</body>
</html>
`);
}
for (const f of ['index.html', 'style.css', 'icon.svg']) fs.copyFileSync(path.join(here, f), path.join(dist, f));
fs.copyFileSync(path.join(here, 'node_modules/@fontsource-variable/archivo/files/archivo-latin-standard-normal.woff2'), path.join(dist, 'archivo.woff2'));
fs.cpSync(images, path.join(dist, 'images'), { recursive: true });

// Every local link and asset in the finished site must exist.
for (const dir of [dist, path.join(dist, 'docs')]) {
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.html'))) {
    for (const [, u] of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/(?:href|src)="(?!https?:)([^"#]+)/g)) {
      const t = path.join(dir, u);
      if (!fs.existsSync(t) || (fs.statSync(t).isDirectory() && !fs.existsSync(path.join(t, 'index.html')))) errors.push(`${f}: missing ${u}`);
    }
  }
}
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`built ${pages.length} pages`);
