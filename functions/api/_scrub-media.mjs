// Removes location (and other personal metadata) from photos and videos without re-encoding.
// Metadata is overwritten in place, so the file keeps its size and every internal offset stays
// valid. Anything not recognised as needed for display is blanked, and a file that can't be
// understood throws a ScrubError: never store the original instead.
//
// planScrub(blob) -> { mediaType, contentType, patches: [{ start, end, bytes? }] }
//   (a patch without bytes means "fill with zeros")

export class ScrubError extends Error {}

const latin1 = new TextDecoder('latin1');
const ascii = text => Uint8Array.from(text, c => c.charCodeAt(0));

export async function planScrub(blob) {
    const head = await readBytes(blob, 0, 12);
    if (head[0] === 0xff && head[1] === 0xd8) {
        return { mediaType: 'photo', contentType: 'image/jpeg', patches: planJpeg(await readBytes(blob, 0, blob.size)) };
    }
    const kind = latin1.decode(head.subarray(4, 8));
    const brand = latin1.decode(head.subarray(8, 12));
    if (kind === 'ftyp' && !/^(hei|hev|mif|msf|avi)/.test(brand)) {
        return {
            mediaType: 'video',
            contentType: brand === 'qt  ' ? 'video/quicktime' : 'video/mp4',
            patches: await planVideo(blob)
        };
    }
    throw new ScrubError('This file type can\'t have its location data removed. Please use a JPEG photo or an MP4/MOV video.');
}

// The whole scrubbed file in memory (photos only; videos should use scrubbedStream).
export async function scrubbedBytes(blob, patches) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    applyPatches(bytes, 0, patches);
    return bytes;
}

// The scrubbed file as a stream, so a large video is never copied in memory.
export function scrubbedStream(blob, patches) {
    let position = 0;
    return blob.stream().pipeThrough(new TransformStream({
        transform(chunk, controller) {
            const bytes = new Uint8Array(chunk);
            applyPatches(bytes, position, patches);
            position += bytes.length;
            controller.enqueue(bytes);
        }
    }));
}

function applyPatches(bytes, offset, patches) {
    const limit = offset + bytes.length;
    for (const { start, end, bytes: replacement } of patches) {
        if (start >= limit) break; // patches are in file order
        const from = Math.max(start, offset);
        const to = Math.min(end, limit);
        if (from >= to) continue;
        if (replacement) bytes.set(replacement.subarray(from - start, to - start), from - offset);
        else bytes.fill(0, from - offset, to - offset);
    }
}

async function readBytes(blob, start, end) {
    return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

// ---------- JPEG ----------

// One file can hold several JPEGs back to back (iPhones append an HDR brightness map), and each
// can have its own Exif.
function planJpeg(b) {
    const patches = [];
    let at = 0;
    while (at < b.length) {
        if (b[at] === 0xff && b[at + 1] === 0xd8 && b[at + 2] === 0xff) {
            at = planOneJpeg(b, at, patches);
            continue;
        }
        // Between images only padding is expected. Blank anything else (e.g. an Android motion
        // photo's video) up to the next embedded image.
        const start = at;
        do { at = b.indexOf(0xff, at + 1); } while (at !== -1 && !(b[at + 1] === 0xd8 && b[at + 2] === 0xff));
        if (at === -1) at = b.length;
        patches.push({ start, end: at });
    }
    return patches;
}

function planOneJpeg(b, start, patches) {
    let at = start + 2;
    while (at < b.length) {
        if (b[at] !== 0xff) throw new ScrubError('This photo looks damaged, so its location data could not be removed.');
        const marker = b[at + 1];
        if (marker === 0xff) { at += 1; continue; }
        if (marker === 0xd9) return at + 2;
        const end = at + 2 + b[at + 2] * 256 + b[at + 3];
        if (!(end >= at + 4 && end <= b.length)) throw new ScrubError('This photo looks cut off, so its location data could not be removed.');
        if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
            const payload = b.subarray(at + 4, end);
            const bytes = cleanSegment(marker, payload, start > 0);
            if (bytes !== payload) patches.push({ start: at + 4, end, bytes });
        }
        at = end;
        if (marker === 0xda) {
            // Skip the picture data to the next real marker (FF00 and FFD0-FFD7 belong to it).
            for (at = b.indexOf(0xff, at); at !== -1; at = b.indexOf(0xff, at + 1)) {
                const next = b[at + 1];
                if (next !== 0 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) break;
            }
            if (at === -1) return b.length;
        }
    }
    return b.length;
}

// Returns the payload itself to keep it, replacement bytes, or undefined to blank it.
function cleanSegment(marker, payload, embedded) {
    const name = latin1.decode(payload.subarray(0, 40));
    if (marker === 0xe0 && name.startsWith('JFIF\0')) return payload;
    if (marker === 0xe2 && /^(ICC_PROFILE\0|MPF\0|urn:iso:std:iso:ts:21496)/.test(name)) return payload;
    if (marker === 0xea && name.startsWith('AROT')) return payload;
    if (marker === 0xee && name.startsWith('Adobe')) return payload;
    if (marker === 0xe1 && name.startsWith('Exif\0\0')) return orientationOnly(payload);
    if (marker === 0xe1 && embedded && name.startsWith('http://ns.adobe.com/xap/1.0/')) {
        // The brightness map's own settings; keep them as long as nothing else is in there.
        const xmp = latin1.decode(payload);
        if (/HDRGainMap|hdrgm/.test(xmp) && !/gps|location|latitude|longitude|city|address/i.test(xmp)) return payload;
    }
    return undefined;
}

// An Exif block of the same length holding only which way up the photo goes.
function orientationOnly(payload) {
    const bytes = new Uint8Array(payload.length);
    const orientation = readOrientation(payload);
    if (payload.length < 32 || orientation === 1) return bytes;
    bytes.set([
        0x45, 0x78, 0x69, 0x66, 0, 0,               // "Exif"
        0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8,            // big-endian, first directory at 8
        0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0,
        0, 0, 0, 0
    ]);
    return bytes;
}

function readOrientation(payload) {
    const tiff = new DataView(payload.buffer, payload.byteOffset + 6, payload.length - 6);
    try {
        const little = tiff.getUint16(0) === 0x4949;
        const directory = tiff.getUint32(4, little);
        const count = tiff.getUint16(directory, little);
        for (let i = 0; i < count; i++) {
            const entry = directory + 2 + i * 12;
            if (tiff.getUint16(entry, little) === 0x0112) {
                const value = tiff.getUint16(entry + 8, little);
                return value >= 1 && value <= 8 ? value : 1;
            }
        }
    } catch { /* unreadable Exif: treat as upright */ }
    return 1;
}

// ---------- MP4 / MOV ----------

const KEEP_TOP = ['ftyp', 'moov', 'mdat', 'wide'];
const KEEP_MOOV = ['mvhd', 'trak', 'iods'];
const KEEP_TRAK = ['tkhd', 'tapt', 'edts', 'tref', 'mdia'];
const KEEP_HANDLERS = ['vide', 'soun', 'auxv', 'tmcd'];
const MAX_MOOV = 32 * 1024 * 1024;

async function planVideo(blob) {
    const patches = [];
    const mediaData = [];
    let moov = null;
    let at = 0;
    while (at < blob.size) {
        const box = readBox(await readBytes(blob, at, at + 16), 0, blob.size - at);
        if (box.type === 'moof') throw new ScrubError('This kind of video can\'t have its location data removed. Please save it as a regular MP4 or MOV.');
        if (box.type === 'moov') moov = { start: at, end: at + box.end };
        else if (box.type === 'mdat') mediaData.push({ start: at + box.body, end: at + box.end });
        else if (!KEEP_TOP.includes(box.type)) blank(patches, at, box);
        at += box.end;
    }
    if (!moov || moov.end - moov.start > MAX_MOOV) throw new ScrubError('This video could not be read, so its location data could not be removed.');

    const b = await readBytes(blob, moov.start, moov.end);
    const used = [];
    for (const box of children(b, readBox(b, 0, b.length))) {
        if (box.type === 'cmov') throw new ScrubError('This kind of video can\'t have its location data removed.');
        if (!KEEP_MOOV.includes(box.type)) blank(patches, moov.start, box);
        else if (box.type === 'trak') used.push(...planTrack(b, box, moov.start, patches));
    }

    // Blank everything in the media data that no kept track plays. Longer iPhone videos have a
    // crash-recovery copy of the header, coordinates included, abandoned in there.
    used.sort((x, y) => x.start - y.start);
    for (const area of mediaData) {
        let at = area.start;
        for (const { start, end } of used) {
            if (end <= at || start >= area.end) continue;
            if (start > at) patches.push({ start: at, end: start });
            at = end;
        }
        if (at < area.end) patches.push({ start: at, end: area.end });
    }
    return patches.sort((x, y) => x.start - y.start);
}

// Returns where the track's data sits, or nothing if the whole track is dropped.
function planTrack(b, trak, base, patches) {
    const mdia = child(b, trak, 'mdia');
    const handlerBox = child(b, mdia, 'hdlr');
    const handler = latin1.decode(b.subarray(handlerBox.body + 8, handlerBox.body + 12));
    const table = child(b, child(b, mdia, 'minf'), 'stbl');
    const stsd = child(b, table, 'stsd');
    const format = latin1.decode(b.subarray(stsd.body + 12, stsd.body + 16));
    const description = latin1.decode(b.subarray(stsd.body, stsd.end));

    // Timed data tracks can record a GPS trail (GoPro, some Android phones). Apple's are kept when
    // the list of what they record has no location in it.
    const harmless = KEEP_HANDLERS.includes(handler)
        || (handler === 'meta' && format === 'mebx' && !/location|gps|6709/i.test(description));
    if (!harmless) {
        blank(patches, base, trak);
        return [];
    }
    for (const box of children(b, trak)) {
        if (!KEEP_TRAK.includes(box.type)) blank(patches, base, box);
    }
    for (const box of children(b, mdia)) {
        if (box.type === 'udta' || box.type === 'meta') blank(patches, base, box);
    }
    return sampleRanges(b, table, handler);
}

// Turn a box into zero-filled free space.
function blank(patches, base, box) {
    patches.push({ start: base + box.start + 4, end: base + box.start + 8, bytes: ascii('free') });
    patches.push({ start: base + box.body, end: base + box.end });
}

function readBox(b, start, limit) {
    const view = new DataView(b.buffer, b.byteOffset, b.length);
    if (start + 8 > b.length) throw new ScrubError('This video looks cut off, so its location data could not be removed.');
    let size = view.getUint32(start);
    let body = start + 8;
    if (size === 1) {
        if (start + 16 > b.length) throw new ScrubError('This video looks cut off, so its location data could not be removed.');
        size = Number(view.getBigUint64(start + 8));
        body = start + 16;
    } else if (size === 0) {
        size = limit - start;
    }
    if (size < body - start || start + size > limit) throw new ScrubError('This video looks damaged, so its location data could not be removed.');
    return { type: latin1.decode(b.subarray(start + 4, start + 8)), start, body, end: start + size };
}

function children(b, parent) {
    const boxes = [];
    // A leftover of under 8 bytes is QuickTime's end-of-list marker.
    for (let at = parent.body; at + 8 <= parent.end;) {
        const box = readBox(b, at, parent.end);
        boxes.push(box);
        at = box.end;
    }
    return boxes;
}

function child(b, parent, type) {
    const box = children(b, parent).find(item => item.type === type);
    if (!box) throw new ScrubError('This video could not be read, so its location data could not be removed.');
    return box;
}

// Where in the file a track's data sits.
function sampleRanges(b, table, handler) {
    const view = new DataView(b.buffer, b.byteOffset, b.length);
    const boxes = children(b, table);
    const find = type => boxes.find(box => box.type === type);
    const [stsz, stsc, stco, co64] = ['stsz', 'stsc', 'stco', 'co64'].map(find);
    const offsets = stco || co64;
    if (!stsz || !stsc || !offsets) throw new ScrubError('This video could not be read, so its location data could not be removed.');
    const fixedSize = view.getUint32(stsz.body + 4);
    // Old-style sound tracks count samples without giving their real size.
    if (handler === 'soun' && fixedSize === 1) throw new ScrubError('This video\'s sound format can\'t be checked for location data. Please save it as a regular MP4 or MOV.');
    const runs = view.getUint32(stsc.body + 4);
    const chunks = view.getUint32(offsets.body + 4);
    const ranges = [];
    let sample = 0;
    let run = 0;
    for (let chunk = 0; chunk < chunks; chunk++) {
        while (run + 1 < runs && view.getUint32(stsc.body + 8 + (run + 1) * 12) <= chunk + 1) run++;
        const perChunk = view.getUint32(stsc.body + 8 + run * 12 + 4);
        const start = stco ? view.getUint32(stco.body + 8 + chunk * 4) : Number(view.getBigUint64(co64.body + 8 + chunk * 8));
        let end = start;
        for (let i = 0; i < perChunk; i++, sample++) end += fixedSize || view.getUint32(stsz.body + 12 + sample * 4);
        ranges.push({ start, end });
    }
    return ranges;
}
