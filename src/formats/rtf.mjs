import {
  makeDocIR, paragraph, heading, inlineText, inlineStrong, inlineEm, inlineBreak, lossy,
} from '../ir/model.mjs';

/**
 * RTF parser/renderer (native, level 1).
 * A pragmatic subset: paragraphs, bold/italic, line breaks, unicode escapes,
 * basic headings via \s1..\s9 style references and \outlinelevel.
 */
export function createRtfParser() {
  return {
    kind: 'native',
    parse(ctx) {
      const text = ctx.text;
      const paragraphs = [];
      let current = [];
      const state = { bold: false, italic: false, lossy: [] };
      let i = 0;
      const n = text.length;
      let depth = 0;
      let ignore = false;
      let pendingSpace = false;
      let wordCount = 0;

      const pushText = (s) => {
        if (!s) return;
        const prev = current[current.length - 1];
        if (state.bold) current.push(inlineStrong([inlineText(s)]));
        else if (state.italic) current.push(inlineEm([inlineText(s)]));
        else if (prev && prev.type === 'text') prev.value += s;
        else current.push(inlineText(s));
      };
      const endParagraph = () => {
        if (current.length) paragraphs.push(paragraph(current));
        current = [];
      };

      const readControl = () => {
        // at '\'
        i++;
        let word = '';
        while (i < n && /[a-zA-Z]/.test(text[i])) word += text[i++];
        let param = null;
        let sign = 1;
        if (text[i] === '-') { sign = -1; i++; }
        if (/[0-9]/.test(text[i] ?? '')) {
          let num = '';
          while (i < n && /[0-9]/.test(text[i])) num += text[i++];
          param = sign * Number(num);
        }
        // optional single space delimiter
        if (text[i] === ' ') i++;
        return { word, param };
      };

      while (i < n) {
        const ch = text[i];
        if (ch === '{') { depth++; i++; continue; }
        if (ch === '}') { depth--; i++; ignore = depth > 0 && ignore; continue; }
        if (ch === '\\') {
          if (text[i + 1] === "'") {
            // hex byte
            const hex = text.slice(i + 2, i + 4);
            i += 4;
            if (!ignore) pushText(Buffer.from([parseInt(hex, 16)]).toString('latin1'));
            continue;
          }
          if (text[i + 1] === '\\' || text[i + 1] === '{' || text[i + 1] === '}') {
            if (!ignore) pushText(text[i + 1]);
            i += 2;
            continue;
          }
          if (text[i + 1] === '*') { ignore = true; i += 2; continue; }
          const { word, param } = readControl();
          if (ignore) continue;
          switch (word) {
            case 'par': case 'sect': case 'page':
              endParagraph();
              break;
            case 'line': case 'softline':
              current.push(inlineBreak());
              break;
            case 'b': state.bold = param !== 0; break;
            case 'i': state.italic = param !== 0; break;
            case 'u': {
              const code = param < 0 ? param + 65536 : param;
              pushText(String.fromCharCode(code));
              // skip the fallback \'hh character
              if (text[i] === '\\' && text[i + 1] === "'") i += 4;
              break;
            }
            case 's': case 'outlinelevel': {
              const level = param ?? 0;
              if (level >= 1 && level <= 6 && word === 'outlinelevel') {
                // heading style detected: emit as heading marker instead
                const textSoFar = current;
                current = [];
                if (textSoFar.length) paragraphs.push(heading(level, textSoFar));
              }
              break;
            }
            case 'title': break;
            case 'fonttbl': case 'colortbl': case 'stylesheet': case 'info': case 'pict': case 'object':
              break;
            default:
              break;
          }
          continue;
        }
        if (!ignore) {
          if (ch === '\r' || ch === '\n') { i++; continue; }
          pushText(ch);
        }
        i++;
      }
      if (current.length) endParagraph();
      if (paragraphs.length === 0) {
        state.lossy.push(lossy('lossy_conversion', ['styles'], 'no paragraph structure recovered'));
      }
      ctx.report(1, 1);
      return makeDocIR({ root: paragraphs, source_format: 'rtf', lossy: state.lossy });
    },
  };
}

export function createRtfRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const out = ['{\\rtf1\\ansi\\deff0'];
      for (const node of ctx.ir.root) {
        if (node.type === 'heading') {
          out.push('\\par ' + renderInlines(node.inlines) + '\\par');
        } else if (node.type === 'paragraph') {
          out.push('\\par ' + renderInlines(node.inlines) + '\\par');
        } else if (node.type === 'code_block') {
          out.push('\\par\\f1 ' + escapeRtf(node.text) + '\\par');
        } else if (node.type === 'section_break') {
          out.push('\\par\\page\\par');
        }
      }
      out.push('}');
      return out.join('\n') + '\n';
    },
  };
}

function renderInlines(inlines) {
  if (!Array.isArray(inlines)) return '';
  return inlines.map((inl) => {
    switch (inl.type) {
      case 'text': return escapeRtf(inl.value ?? '');
      case 'strong': return `{\\b ${renderInlines(inl.children)}}`;
      case 'em': return `{\\i ${renderInlines(inl.children)}}`;
      case 'code': return `{\\f1 ${escapeRtf(inl.value ?? '')}}`;
      case 'link': return renderInlines(inl.children);
      case 'break': return '\\line ';
      default: return '';
    }
  }).join('');
}

function escapeRtf(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/[{}]/g, (m) => '\\' + m).replace(/\n/g, '\\par ');
}
