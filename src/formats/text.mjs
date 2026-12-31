import { makeDocIR, paragraph, codeBlock, inlineText, inlineBreak, inlineToText } from '../ir/model.mjs';

/** Plain text parser/renderer (native, level 1). Lossless for text-only docs. */
export function createTextParser() {
  return {
    kind: 'native',
    parse(ctx) {
      const text = ctx.text.replace(/\r\n?/g, '\n');
      const blocks = [];
      const paras = text.split(/\n[ \t]*\n/);
      ctx.report(0, paras.length);
      paras.forEach((p, idx) => {
        if (idx % 20 === 0) { ctx.check(); ctx.report(idx, paras.length); }
        const lines = p.split('\n');
        const inlines = [];
        lines.forEach((line, li) => {
          if (li % 1024 === 0) ctx.check();
          if (li > 0) inlines.push(inlineBreak());
          inlines.push(inlineText(line));
        });
        blocks.push(paragraph(inlines));
      });
      ctx.report(paras.length, paras.length);
      return makeDocIR({ root: blocks, source_format: 'text' });
    },
  };
}

export function createTextRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const out = [];
      ctx.ir.root.forEach((n, idx) => {
        if (idx % 50 === 0) { ctx.report(idx, ctx.ir.root.length); ctx.check(); }
        switch (n.type) {
          case 'heading':
            out.push(inlineToText(n.inlines));
            out.push('');
            break;
          case 'paragraph':
            out.push(inlineToText(n.inlines).replace(/\n{2,}/g, '\n'));
            out.push('');
            break;
          case 'code_block':
            out.push(n.text);
            out.push('');
            break;
          case 'list':
            for (const blocks of n.items) {
              const text = blocks.map((b) => (b.type === 'paragraph' ? inlineToText(b.inlines) : '')).join(' ').trim();
              out.push(`  - ${text}`);
            }
            out.push('');
            break;
          case 'table': {
            if (n.header?.length) out.push(n.header.join('\t'));
            for (const r of n.rows ?? []) out.push(r.join('\t'));
            out.push('');
            break;
          }
          case 'quote':
            out.push(n.blocks.map((b) => inlineToText(b.inlines ?? [])).join('\n'));
            out.push('');
            break;
          case 'formula':
            out.push(n.latex);
            out.push('');
            break;
          case 'image':
            out.push(`[image: ${n.alt || n.resource_id}]`);
            out.push('');
            break;
          case 'section_break':
            out.push('---');
            out.push('');
            break;
          default:
            break;
        }
      });
      return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
    },
  };
}

export { codeBlock };
