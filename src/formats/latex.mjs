import fs from 'node:fs';
import path from 'node:path';
import {
  makeDocIR, paragraph, heading, list, table, image, codeBlock, formula,
  inlineText, inlineStrong, inlineEm, inlineCode, lossy,
} from '../ir/model.mjs';
import { makeResource, insertResource, sha256Hex } from '../ir/resource.mjs';
import { guessMediaType } from './markdown.mjs';

/**
 * LaTeX parser/renderer (native, level 1). Covers the common document
 * structure; macro definitions and packages are reported as lossy.
 */
const SECTION_LEVELS = {
  part: 1,
  chapter: 1,
  section: 1,
  subsection: 2,
  subsubsection: 3,
  paragraph: 4,
  subparagraph: 5,
};

export function createLatexParser() {
  return {
    kind: 'native',
    parse(ctx) {
      const raw = ctx.text.replace(/(?<!\\)%.*$/gm, '');
      const state = { resources: [], lossy: [], baseDir: ctx.baseDir };
      if (/\\usepackage/.test(raw)) state.lossy.push(lossy('lossy_conversion', ['packages'], 'preamble packages not applied'));
      if (/\\newcommand|\\def\b/.test(raw)) state.lossy.push(lossy('lossy_conversion', ['macros'], 'macro definitions not expanded'));

      const body = raw.replace(/\\begin\{document\}/, '').replace(/\\end\{document\}/, '');
      const blocks = parseLatexBlocks(body, state, ctx);
      ctx.report(1, 1);
      return makeDocIR({ root: blocks, resources: state.resources, source_format: 'latex', lossy: state.lossy });
    },
  };
}

function parseLatexBlocks(src, state, ctx) {
  const blocks = [];
  let i = 0;
  const n = src.length;

  const readGroup = () => {
    // expects '{' at i
    if (src[i] !== '{') return '';
    let depth = 1;
    let j = i + 1;
    let out = '';
    while (j < n && depth > 0) {
      if (src[j] === '\\') { out += src[j] + (src[j + 1] ?? ''); j += 2; continue; }
      if (src[j] === '{') depth++;
      if (src[j] === '}') { depth--; if (depth === 0) break; }
      out += src[j];
      j++;
    }
    i = j + 1;
    return out;
  };

  while (i < n) {
    if (ctx) ctx.check();
    const rest = src.slice(i);

    // environments
    const env = rest.match(/^\\begin\{([^}]+)\}/);
    if (env) {
      const name = env[1];
      const endTag = `\\end{${name}}`;
      const endIdx = src.indexOf(endTag, i + env[0].length);
      const inner = src.slice(i + env[0].length, endIdx < 0 ? n : endIdx);
      i = endIdx < 0 ? n : endIdx + endTag.length;

      if (name === 'itemize' || name === 'enumerate') {
        blocks.push(parseListEnv(inner, name === 'enumerate', state));
      } else if (name === 'verbatim' || name === 'lstlisting') {
        blocks.push(codeBlock(inner.replace(/^\n/, '').replace(/\n$/, ''), ''));
      } else if (name === 'equation' || name === 'equation*' || name === 'align' || name === 'align*' || name === 'displaymath') {
        blocks.push(formula(inner.trim(), true));
      } else if (name === 'tabular' || name === 'tabularx' || name === 'longtable') {
        blocks.push(parseTabular(inner));
      } else if (name === 'center' || name === 'flushleft' || name === 'flushright' || name === 'quote' || name === 'figure') {
        blocks.push(...parseLatexBlocks(inner, state, null));
      } else {
        state.lossy.push(lossy('lossy_conversion', ['environments'], name));
        blocks.push(...parseLatexBlocks(inner, state, null));
      }
      continue;
    }

    // sectioning
    const sec = rest.match(/^\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\{/);
    if (sec) {
      i += sec[0].length;
      const title = readGroup();
      blocks.push(heading(SECTION_LEVELS[sec[1]] ?? 1, parseLatexInlines(title, state)));
      continue;
    }

    // display math \[...\] or $$...$$
    const disp = rest.match(/^\\\[([\s\S]*?)\\\]/) ?? rest.match(/^\$\$([\s\S]*?)\$\$/);
    if (disp) {
      blocks.push(formula(disp[1].trim(), true));
      i += disp[0].length;
      continue;
    }

    // includegraphics
    const img = rest.match(/^\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/);
    if (img) {
      const id = registerImage(img[1], state);
      blocks.push(image(id, path.basename(img[1])));
      i += img[0].length;
      continue;
    }

    // paragraph: up to blank line
    const paraMatch = rest.match(/^([\s\S]*?)(?:\n[ \t]*\n|$)/);
    const chunk = paraMatch ? paraMatch[1] : rest;
    i += paraMatch ? paraMatch[0].length : rest.length;
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    if (/^\\(maketitle|tableofcontents|newpage|clearpage|bigskip|medskip|smallskip|noindent|centering)\b/.test(trimmed)) {
      if (/^\\newpage|^\\clearpage/.test(trimmed)) blocks.push({ type: 'section_break' });
      continue;
    }
    const inlines = parseLatexInlines(trimmed.replace(/\n/g, ' '), state);
    if (inlines.length) blocks.push(paragraph(inlines));
  }
  return blocks;
}

function parseListEnv(inner, ordered, state) {
  const items = inner.split(/\\item\b/).slice(1).map((s) => s.trim());
  return list(ordered, items.map((it) => [paragraph(parseLatexInlines(it.replace(/\n+/g, ' '), state))]));
}

function parseTabular(inner) {
  const rows = inner.split(/\\\\/).map((r) => r.trim()).filter(Boolean)
    .map((r) => r.split('&').map((c) => c.trim()));
  const header = rows.shift() ?? [];
  return table(header, rows);
}

function parseLatexInlines(src, state) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf) { out.push(inlineText(buf)); buf = ''; } };
  let i = 0;
  const n = src.length;
  const readGroup = () => {
    if (src[i] !== '{') return '';
    let depth = 1;
    let j = i + 1;
    let res = '';
    while (j < n && depth > 0) {
      if (src[j] === '{') depth++;
      if (src[j] === '}') { depth--; if (depth === 0) break; }
      res += src[j];
      j++;
    }
    i = j + 1;
    return res;
  };
  while (i < n) {
    const rest = src.slice(i);
    const cmd = rest.match(/^\\(textbf|textit|emph|texttt|textrm|textsf|textsc|underline|href|url)\s*\{/);
    if (cmd) {
      i += cmd[0].length;
      const inner = readGroup();
      const kind = cmd[1];
      if (kind === 'textbf') { flush(); out.push(inlineStrong(parseLatexInlines(inner, state))); }
      else if (kind === 'textit' || kind === 'emph') { flush(); out.push(inlineEm(parseLatexInlines(inner, state))); }
      else if (kind === 'texttt') { flush(); out.push(inlineCode(inner)); }
      else if (kind === 'href') {
        flush();
        // href{url}{text}
        const text = src[i] === '{' ? readGroup() : inner;
        out.push({ type: 'link', href: inner, children: parseLatexInlines(text, state) });
      } else if (kind === 'url') {
        flush();
        out.push({ type: 'link', href: inner, children: [inlineText(inner)] });
      } else {
        buf += inner;
      }
      continue;
    }
    if (rest.startsWith('\\\\')) { buf += ' '; i += 2; continue; }
    if (rest.startsWith('\\,')) { buf += ' '; i += 2; continue; }
    if (rest.startsWith('\\&')) { buf += '&'; i += 2; continue; }
    if (rest.startsWith('\\%')) { buf += '%'; i += 2; continue; }
    if (rest.startsWith('\\_')) { buf += '_'; i += 2; continue; }
    if (rest.startsWith('\\$')) { buf += '$'; i += 2; continue; }
    if (rest.startsWith('$')) {
      const m = rest.match(/^\$([^$]+)\$/);
      if (m) { flush(); out.push({ type: 'formula', latex: m[1], display: false }); i += m[0].length; continue; }
    }
    if (src[i] === '\\') {
      const m = rest.match(/^\\([a-zA-Z]+)/);
      if (m) {
        state.lossy.push(lossy('lossy_conversion', ['macros'], `\\${m[1]}`));
        i += m[0].length;
        continue;
      }
      i++;
      continue;
    }
    if (src[i] === '{' || src[i] === '}') { i++; continue; }
    buf += src[i];
    i++;
  }
  flush();
  return out;
}

function registerImage(src, state) {
  const baseDir = state.baseDir ?? process.cwd();
  const abs = path.isAbsolute(src) ? src : path.resolve(baseDir, src);
  try {
    const bytes = fs.readFileSync(abs);
    const res = makeResource({ data: bytes, mediaType: guessMediaType(src), filename: path.basename(abs) });
    insertResource(state.resources, res);
    return res.id;
  } catch (err) {
    state.lossy.push(lossy('lossy_conversion', ['missing_images'], `${src}: ${err.code ?? err.message}`));
    return `missing_${sha256Hex(Buffer.from(src)).slice(0, 8)}`;
  }
}

// --- renderer -------------------------------------------------------------

export function createLatexRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const out = ['\\documentclass{article}', '\\usepackage[utf8]{inputenc}', '\\begin{document}', ''];
      for (const node of ctx.ir.root) {
        out.push(renderNode(node));
        out.push('');
      }
      out.push('\\end{document}');
      return out.join('\n') + '\n';
    },
  };
}

function renderNode(node) {
  switch (node.type) {
    case 'heading': {
      const cmd = ['section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'subparagraph'][Math.min(5, Math.max(0, node.level - 1))];
      return `\\${cmd}{${renderInlines(node.inlines)}}`;
    }
    case 'paragraph':
      return renderInlines(node.inlines);
    case 'code_block':
      return `\\begin{verbatim}\n${node.text}\n\\end{verbatim}`;
    case 'formula':
      return node.display ? `\\[\n${node.latex}\n\\]` : `$${node.latex}$`;
    case 'list': {
      const env = node.ordered ? 'enumerate' : 'itemize';
      const items = node.items.map((b) => `  \\item ${b.map((x) => renderNode(x)).join(' ')}`).join('\n');
      return `\\begin{${env}}\n${items}\n\\end{${env}}`;
    }
    case 'section_break':
      return '\\newpage';
    default:
      return '';
  }
}

function renderInlines(inlines) {
  if (!Array.isArray(inlines)) return '';
  return inlines.map((inl) => {
    switch (inl.type) {
      case 'text': return escapeLatex(inl.value ?? '');
      case 'strong': return `\\textbf{${renderInlines(inl.children)}}`;
      case 'em': return `\\emph{${renderInlines(inl.children)}}`;
      case 'code': return `\\texttt{${escapeLatex(inl.value ?? '')}}`;
      case 'link': return `\\href{${escapeLatex(inl.href)}}{${renderInlines(inl.children)}}`;
      case 'break': return '\\\\';
      default: return '';
    }
  }).join('');
}

function escapeLatex(s) {
  return String(s).replace(/([&%$#_{}])/g, '\\$1').replace(/~/g, '\\textasciitilde{}').replace(/\^/g, '\\textasciicircum{}');
}
