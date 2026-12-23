import { Worker } from 'node:worker_threads';
import { conversationImageMime } from './image-type.js';
import { decodeFileText } from './text.js';

export const MAX_PREVIEW_BYTES = 64 * 1024 * 1024;
export const MAX_DOCUMENT_INPUT = MAX_PREVIEW_BYTES;
export type DocumentKind = 'pdf' | 'docx' | 'xlsx';
export type ReadContent = { mimeType: string; text: string | null; truncated: boolean; binary: boolean; reason?: string; data?: string };
const types = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };

export function documentKind(name: string, mime: string, bytes: Buffer): DocumentKind | undefined {
    if (bytes.subarray(0, 5).toString('latin1') === '%PDF-' || /\.pdf$/i.test(name) || mime === types.pdf) return 'pdf';
    if (/\.docx$/i.test(name) || mime === types.docx) return 'docx';
    if (/\.xlsx$/i.test(name) || mime === types.xlsx) return 'xlsx';
    return undefined;
}

function extractDocument(kind: DocumentKind, bytes: Buffer, limit: number): Promise<Pick<ReadContent, 'text' | 'truncated' | 'reason'>> {
    // Transfer only the authorized file bytes, never a pooled Buffer's backing store.
    const input = Uint8Array.from(bytes);
    return new Promise(resolve => {
        const worker = new Worker(new URL('./document-worker.js', import.meta.url), {
            workerData: { kind, input, limit }, transferList: [input.buffer], execArgv: [],
            resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
        });
        const unavailable = { text: null, truncated: false, reason: '文档解析失败或超过读取限制。' };
        const stop = () => { resolve(unavailable); void worker.terminate(); };
        const timer = setTimeout(stop, 60_000);
        worker.once('error', stop);
        worker.once('message', result => { clearTimeout(timer); resolve(result); void worker.terminate(); });
        worker.once('exit', () => { clearTimeout(timer); resolve(unavailable); });
    });
}

const binaryName = /\.(?:zip|gz|bz2|xz|7z|rar|tar|pdf|doc|xls[xm]?|ppt[xm]?|docm|od[stp]|rtf|exe|dll|dylib|wasm|class|sqlite3?|db|woff2?|ttf|otf|png|jpe?g|gif|webp|heic|mp[34]|wav|mov)$/i;
export async function readFileContent(name: string, mime: string, bytes: Buffer, size: number, limit: number, imageData = false): Promise<ReadContent> {
    const image = conversationImageMime(bytes);
    if (image) return { mimeType: image, binary: true, text: null, truncated: size > limit, ...(imageData && size <= limit && bytes.length === size ? { data: bytes.toString('base64') } : {}) };
    const kind = documentKind(name, mime, bytes);
    if (kind) {
        const unavailable = size > MAX_DOCUMENT_INPUT || bytes.length !== size;
        const body = unavailable ? { text: null, truncated: true, reason: '文档超过本次读取上限。' } : await extractDocument(kind, bytes, limit);
        return { mimeType: types[kind], binary: true, ...body };
    }
    const type = mime.toLowerCase().split(';')[0].trim();
    const magic = bytes.subarray(0, 5).toString('latin1');
    const binary = binaryName.test(name) || /^(?:audio|video|font)\//.test(type) || type.startsWith('image/') && type !== 'image/svg+xml'
        || /^(?:application\/(?:zip|gzip|x-7z-compressed|vnd\.openxmlformats-officedocument\..+))$/.test(type)
        || magic.startsWith('PK\x03\x04') || magic.startsWith('PK\x05\x06') || magic.startsWith('\x1f\x8b') || magic.startsWith('\x7fELF') || magic.startsWith('RIFF');
    const text = binary ? null : decodeFileText(name, mime, bytes, size, limit);
    if (text) return { mimeType: type && type !== 'application/octet-stream' ? type : 'text/plain', binary: false, ...text };
    return { mimeType: type && type !== 'text/plain' ? type : 'application/octet-stream', binary: true, text: null, truncated: bytes.length < size };
}
