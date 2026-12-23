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


function xmlAttribute(tag: any, name: string): string {
    const value = tag.attributes?.[name];
    return typeof value === "string" ? value : typeof value?.value === "string" ? value.value : "";
}
function xmlText(bytes: Buffer): string {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}
function zipTarget(target: string): string {
    const parts: string[] = [];
    for (const part of (target.startsWith("/") ? target.slice(1) : `xl/${target}`).split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") { parts.pop(); continue; }
        parts.push(part);
    }
    return parts.join("/");
}

async function readSpreadsheet() {
    const { fromBufferPromise } = await import('yauzl');
    const { default: sax } = await import('sax');
    const archive = await fromBufferPromise(Buffer.from(input.buffer, input.byteOffset, input.byteLength), { lazyEntries: true });
    try {
        if (archive.entryCount > 4096) throw Error('Spreadsheet too large');
        const entries = new Map<string, Buffer>(); let total = 0;
        const wanted = (name: string) => name === 'xl/workbook.xml' || name === 'xl/_rels/workbook.xml.rels' || name === 'xl/sharedStrings.xml' || name === 'xl/styles.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name);
        for await (const entry of archive.eachEntry()) {
            if (!wanted(entry.fileName)) continue;
            if (entry.uncompressedSize > 128 * 1024 * 1024 || total + entry.uncompressedSize > 256 * 1024 * 1024 || entry.isEncrypted()) throw Error('Spreadsheet too large');
            const stream = await archive.openReadStreamPromise(entry), chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(chunk);
            const bytes = Buffer.concat(chunks);
            if (bytes.length !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) throw Error('Damaged spreadsheet');
            total += bytes.length; entries.set(entry.fileName, bytes);
        }
        const workbook = entries.get('xl/workbook.xml'); if (!workbook) throw Error('Missing workbook');
        const sheets: { name: string; relationship: string }[] = [];
        const workbookParser = sax.parser(true, { xmlns: true });
        workbookParser.ondoctype = () => { throw Error('Unsupported document declaration'); };
        workbookParser.onopentag = (tag: any) => { if (tag.local === 'sheet') sheets.push({ name: xmlAttribute(tag, 'name') || `Sheet ${sheets.length + 1}`, relationship: xmlAttribute(tag, 'r:id') }); };
        workbookParser.write(xmlText(workbook)).close();
        if (!sheets.length) throw Error('Missing worksheets');

        const relations = new Map<string, string>();
        const relationBytes = entries.get('xl/_rels/workbook.xml.rels');
        if (relationBytes) {
            const relationParser = sax.parser(true, { xmlns: true });
            relationParser.ondoctype = () => { throw Error('Unsupported document declaration'); };
            relationParser.onopentag = (tag: any) => { if (tag.local === 'Relationship' && xmlAttribute(tag, 'Type').endsWith('/worksheet')) relations.set(xmlAttribute(tag, 'Id'), zipTarget(xmlAttribute(tag, 'Target'))); };
            relationParser.write(xmlText(relationBytes)).close();
        }

        const shared: string[] = [];
        const sharedBytes = entries.get('xl/sharedStrings.xml');
        if (sharedBytes) {
            let inside = false, text = false, value = '';
            const sharedParser = sax.parser(true, { xmlns: true });
            sharedParser.ondoctype = () => { throw Error('Unsupported document declaration'); };
            sharedParser.onopentag = (tag: any) => { if (tag.local === 'si') { inside = true; value = ''; } else if (inside && tag.local === 't') text = true; };
            sharedParser.ontext = parser => { if (inside && text) value += parser; };
            sharedParser.onclosetag = (tag: any) => { const local = typeof tag === 'string' ? tag : tag.local; if (local === 't') text = false; else if (local === 'si' && inside) { shared.push(value); inside = false; } };
            sharedParser.write(xmlText(sharedBytes)).close();
        }

        const customFormats = new Map<number, string>(), cellFormats: number[] = [];
        const styleBytes = entries.get('xl/styles.xml');
        if (styleBytes) {
            let cellXfs = false;
            const styleParser = sax.parser(true, { xmlns: true });
            styleParser.ondoctype = () => { throw Error('Unsupported document declaration'); };
            styleParser.onopentag = (tag: any) => {
                if (tag.local === 'numFmt') customFormats.set(Number(xmlAttribute(tag, 'numFmtId')), xmlAttribute(tag, 'formatCode'));
                else if (tag.local === 'cellXfs') cellXfs = true;
                else if (cellXfs && tag.local === 'xf') cellFormats.push(Number(xmlAttribute(tag, 'numFmtId')) || 0);
            };
            styleParser.onclosetag = (tag: any) => { if ((typeof tag === 'string' ? tag : tag.local) === 'cellXfs') cellXfs = false; };
            styleParser.write(xmlText(styleBytes)).close();
        }
        const builtinDates = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
        const dateFormat = (style: number) => {
            const id = cellFormats[style] ?? 0;
            if (builtinDates.has(id)) return true;
            const code = (customFormats.get(id) ?? '').replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
            return /[ydhs]/i.test(code);
        };
        const dateValue = (raw: string) => {
            const serial = Number(raw); if (!Number.isFinite(serial)) return raw;
            const date = new Date(Math.round((serial - 25569) * 86400000));
            if (Number.isNaN(date.getTime())) return raw;
            const day = date.toISOString().slice(0, 10), time = date.toISOString().slice(11, 19);
            return serial > 0 && serial < 1 ? time : serial % 1 ? `${day} ${time}` : day;
        };
        const columnNumber = (reference: string) => {
            let value = 0; for (const character of reference.toUpperCase().match(/^[A-Z]+/)?.[0] ?? '') value = value * 26 + character.charCodeAt(0) - 64;
            return Math.max(0, value - 1);
        };

        for (const sheet of sheets) {
            const target = relations.get(sheet.relationship); const bytes = target ? entries.get(target) : undefined;
            if (!bytes) throw Error('Missing worksheet');
            append(`## ${sheet.name}\n\n`);
            let inRow = false, cell = false, valueTag = false, formulaTag = false, inline = false, inlineText = false;
            let column = 0, type = '', style = 0, cached = '', formula = '', inlineValue = '', cells: string[] = [], rows = 0;
            const sheetParser = sax.parser(true, { xmlns: true });
            sheetParser.ondoctype = () => { throw Error('Unsupported document declaration'); };
            sheetParser.onopentag = (tag: any) => {
                if (tag.local === 'row') { inRow = true; cells = []; rows++; }
                else if (inRow && tag.local === 'c') { cell = true; column = columnNumber(xmlAttribute(tag, 'r')); type = xmlAttribute(tag, 't'); style = Number(xmlAttribute(tag, 's')) || 0; cached = ''; formula = ''; inlineValue = ''; }
                else if (cell && tag.local === 'v') valueTag = true;
                else if (cell && tag.local === 'f') formulaTag = true;
                else if (cell && tag.local === 'is') inline = true;
                else if (inline && tag.local === 't') inlineText = true;
            };
            sheetParser.ontext = parser => { if (valueTag) cached += parser; else if (formulaTag) formula += parser; else if (inlineText) inlineValue += parser; };
            sheetParser.onclosetag = (tag: any) => {
                const local = typeof tag === 'string' ? tag : tag.local;
                if (local === 'v') valueTag = false;
                else if (local === 'f') formulaTag = false;
                else if (local === 't') inlineText = false;
                else if (local === 'is') inline = false;
                else if (local === 'c' && cell) {
                    let value = '';
                    if (type === 'inlineStr') value = inlineValue;
                    else if (cached) value = type === 's' ? shared[Number(cached)] ?? '' : type === 'b' ? (cached === '1' ? 'TRUE' : 'FALSE') : (type === '' || type === 'n') && dateFormat(style) ? dateValue(cached) : cached;
                    else if (formula) value = `=${formula}`;
                    if (column < 200) cells[column] = value.replace(/[\t\r\n]+/g, ' ');
                    cell = false;
                } else if (local === 'row' && inRow) { while (cells.length && !cells.at(-1)) cells.pop(); if (cells.length) append(`${cells.map(item => item ?? '').join('\t')}\n`); if (rows >= 10000) truncated = true; inRow = false; }
            };
            sheetParser.write(xmlText(bytes)).close();
            append('\n');
        }
    } finally { archive.close(); }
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
    if (kind === 'pdf') await readPdf(); else if (kind === 'docx') await readWord(); else await readSpreadsheet();
    const text = parts.join('').trimEnd();
    parentPort!.postMessage(text ? { text, truncated } : { text: null, truncated, reason: kind === 'pdf' ? '未提取到文字。扫描件可将页面作为图片发送。' : kind === 'docx' ? '未提取到 Word 正文文字。' : '未提取到工作表内容。' });
} catch (error) {
    const reason = error instanceof Error && error.name === 'PasswordException' ? 'PDF 受密码保护。' : kind === 'xlsx' ? '表格损坏、加密或超出解析限制。' : '文档损坏、加密或超出解析限制。';
    parentPort!.postMessage({ text: null, truncated: false, reason });
}
