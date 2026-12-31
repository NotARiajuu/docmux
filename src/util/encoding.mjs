/** BOMs are authoritative. Prefer UTF-8; only try legacy Chinese for prose. */
export function utf16Bom(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return null;
}

export function decodeDocumentText(bytes, format) {
  const unicode = utf16Bom(bytes);
  if (unicode) return new TextDecoder(unicode, { fatal: true }).decode(bytes);
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  try {
    return utf8.decode(bytes);
  } catch (err) {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw err;
    if (!['text', 'markdown', 'html', 'rst', 'latex'].includes(format)) throw err;
    return new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
}
