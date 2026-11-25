/** Cut at a Unicode scalar boundary, measuring the bytes actually sent in UTF-8. */
export function limitText(text: string, limit: number) {
    if (Buffer.byteLength(text) <= limit) return { text, truncated: false };
    return { text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.from(text).subarray(0, limit), { stream: true }), truncated: true };
}

const textName = /(?:\.(?:text|txt|md|markdown|csv|tsv|jsonl?|ndjson|ya?ml|xml|svg|log|ini|conf|cfg|toml|env|properties|sql|srt|vtt|html?|css|scss|[cm]?[jt]sx?|py|sh|zsh|rb|php|java|kt|go|rs|swift|cpp|cc|[ch]|hpp|diff|patch)|(?:^|\/)(?:readme|license|makefile|dockerfile|\.gitignore|\.env(?:\.[\w-]+)?))$/i;
const controls = /[\x00-\x08\x0e-\x1a\x1c-\x1f\x7f-\x9f]/;

export function decodeFileText(name: string, mime: string, bytes: Buffer, size: number, limit: number) {
    const sample = bytes.subarray(0, Math.max(256, limit * 2 + 4));
    const partial = sample.length < size;
    const declared = /charset\s*=\s*["']?([\w-]+)/i.exec(mime)?.[1].toLowerCase();
    const bom = sample[0] === 0xff && sample[1] === 0xfe ? 'utf-16le' : sample[0] === 0xfe && sample[1] === 0xff ? 'utf-16be' : undefined;
    const utf8Bom = sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf;
    const charset = declared && /^(utf-?8|utf-16[bl]e|gbk|gb2312|gb18030|big5|windows-1252|iso-8859-1)$/.test(declared) ? declared : undefined;
    const explicit = bom ?? (utf8Bom ? 'utf-8' : charset);
    const encodings = [explicit ?? 'utf-8'];
    if (!explicit && (textName.test(name) || mime.startsWith('text/'))) encodings.push('gb18030');
    for (const encoding of encodings) {
        try {
            const text = new TextDecoder(encoding, { fatal: true }).decode(sample, { stream: partial });
            if (controls.test(text)) return null;
            const clipped = limitText(text, limit);
            return { text: clipped.text, truncated: partial || clipped.truncated };
        } catch { /* Try the next plausible encoding only for a known text format. */ }
    }
    return null;
}
