import { crc32 } from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';
import { limitText } from './text.js';
import type { DocumentKind } from './content.js';

const { kind, input, limit }: { kind: DocumentKind; input: Uint8Array; limit: number } = workerData;
const parts: string[] = [];
let used = 0, truncated = false;
function append(value: string) {
    if (truncated) return;
    const next = limitText(value, limit - used);
    parts.push(next.text);
    used += Buffer.byteLength(next.text);
    truncated = next.truncated;
}

async function readPdf() {
    const { getDocument } = await import('unpdf/pdfjs');
    const task = getDocument({ data: input, useWorkerFetch: false, disableFontFace: true, useSystemFonts: false, useWasm: false, verbosity: 0 });
    const pdf = await task.promise;
    try {
        const pages = Math.min(pdf.numPages, 80);
        for (let i = 1; i <= pages && !truncated; i++) {
            const page = await pdf.getPage(i);
            if (i > 1) append('\n');
            const content = await page.getTextContent();
            for (const item of content.items) {
                if ('str' in item) append(item.str + (item.hasEOL ? '\n' : ''));
                if (truncated) break;
            }
            page.cleanup();
        }
        truncated ||= pages < pdf.numPages;
    } finally { await task.destroy(); }
}

async function readWord() {
    const { fromBufferPromise } = await import('yauzl');
    const { default: sax } = await import('sax');
    const archive = await fromBufferPromise(Buffer.from(input.buffer, input.byteOffset, input.byteLength), { lazyEntries: true });
    try {
        if (archive.entryCount > 4096) throw Error('Document too large');
        for await (const entry of archive.eachEntry()) {
            if (entry.fileName !== 'word/document.xml') continue;
            if (entry.uncompressedSize > 8 * 1024 * 1024 || entry.isEncrypted()) throw Error('Unreadable document');
            const stream = await archive.openReadStreamPromise(entry);
            const chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(chunk);
            const xml = Buffer.concat(chunks);
            if (xml.length !== entry.uncompressedSize || crc32(xml) !== entry.crc32) throw Error('Damaged document');
            const encoding = xml[0] === 0xff && xml[1] === 0xfe ? 'utf-16le' : xml[0] === 0xfe && xml[1] === 0xff ? 'utf-16be' : 'utf-8';
            const parser = sax.parser(true, { xmlns: true });
            const elements: string[] = [];
            const word = (uri: string) => uri === 'http://schemas.openxmlformats.org/wordprocessingml/2006/main' || uri === 'http://purl.oclc.org/ooxml/wordprocessingml/main';
            let body = false, text = false, hasBody = false;
            parser.ondoctype = () => { throw Error('Unsupported document declaration'); };
            parser.onopentag = tag => {
                const local = 'uri' in tag && word(tag.uri) ? tag.local : '';
                elements.push(local);
                if (!local) return;
                if (local === 'body') { body = true; hasBody = true; }
                if (!body) return;
                if (local === 't') text = true;
                if (local === 'tab') append('\t');
                if (local === 'br' || local === 'cr') append('\n');
            };
            parser.onclosetag = () => {
                const local = elements.pop();
                if (local === 'body') body = false;
                if (local === 't') text = false;
                if (local === 'p' && body) append('\n');
            };
            parser.ontext = parser.oncdata = value => { if (body && text) append(value); };
            parser.write(new TextDecoder(encoding, { fatal: true }).decode(xml)).close();
            if (!hasBody) throw Error('Missing document body');
            return;
        }
        throw Error('Missing document part');
    } finally { archive.close(); }
}

try {
    if (kind === 'pdf') await readPdf(); else await readWord();
    const text = parts.join('').trimEnd();
    parentPort!.postMessage(text ? { text, truncated } : { text: null, truncated, reason: kind === 'pdf' ? '未提取到文字。扫描件可将页面作为图片发送。' : '未提取到 Word 正文文字。' });
} catch (error) {
    const reason = error instanceof Error && error.name === 'PasswordException' ? 'PDF 受密码保护。' : '文档损坏、加密或超出解析限制。';
    parentPort!.postMessage({ text: null, truncated: false, reason });
}
