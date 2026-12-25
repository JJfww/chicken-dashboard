import { generateJson } from './_ai.js';

// Posts to X as @cluckingtimes. Keys come from scripts/x-authorize.mjs:
// X_API_KEY, X_API_SECRET (the app's consumer keys) and X_ACCESS_TOKEN, X_ACCESS_SECRET (@cluckingtimes).

const SITE_URL = 'https://thecluckingtimes.com';
const API = 'https://api.x.com/2';
const MAX_TEXT = 250; // X counts every link as 23 characters; 250 + space + link stays under 280
const CHUNK_BYTES = 4 * 1024 * 1024; // X wants media chunks of 5 MB or less
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const enc = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// OAuth 1.0a header. Query parameters are signed; JSON and multipart bodies are not.
async function oauthHeader(env, method, url) {
    const { origin, pathname, searchParams } = new URL(url);
    const oauth = {
        oauth_consumer_key: env.X_API_KEY,
        oauth_nonce: crypto.randomUUID().replace(/-/g, ''),
        oauth_signature_method: 'HMAC-SHA1',
        oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
        oauth_token: env.X_ACCESS_TOKEN,
        oauth_version: '1.0'
    };
    const params = [...Object.entries(oauth), ...searchParams.entries()]
        .map(([k, v]) => [enc(k), enc(v)])
        .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : 1) : (ak < bk ? -1 : 1)))
        .map(([k, v]) => `${k}=${v}`)
        .join('&');
    const base = [method, enc(origin + pathname), enc(params)].join('&');
    const key = await crypto.subtle.importKey(
        'raw', new TextEncoder().encode(`${enc(env.X_API_SECRET)}&${enc(env.X_ACCESS_SECRET)}`),
        { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']
    );
    const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(base));
    oauth.oauth_signature = btoa(String.fromCharCode(...new Uint8Array(signature)));
    return 'OAuth ' + Object.keys(oauth).sort().map(k => `${enc(k)}="${enc(oauth[k])}"`).join(', ');
}

async function xFetch(env, method, url, { json, form } = {}) {
    const headers = { Authorization: await oauthHeader(env, method, url) };
    let body;
    if (json) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(json);
    } else if (form) {
        body = form;
    }
    const response = await fetch(url, { method, headers, body });
    const text = await response.text();
    if (!response.ok) throw new Error(`X API ${pathOf(url)} (${response.status}): ${text.slice(0, 500)}`);
    return text ? JSON.parse(text) : {};
}
const pathOf = url => new URL(url).pathname;

function requireKeys(env) {
    if (!env.X_API_KEY || !env.X_API_SECRET || !env.X_ACCESS_TOKEN || !env.X_ACCESS_SECRET) {
        throw new Error('X keys are not set');
    }
}

// Chunked upload (works for images and video). readChunk(offset, length) returns bytes.
// Returns the media id once X has finished processing it.
export async function uploadMedia(env, { size, type, category, readChunk }) {
    requireKeys(env);
    const init = await xFetch(env, 'POST', `${API}/media/upload/initialize`, {
        json: { media_type: type, total_bytes: size, media_category: category }
    });
    const id = init.data.id;
    for (let offset = 0, index = 0; offset < size; offset += CHUNK_BYTES, index++) {
        const form = new FormData();
        form.append('segment_index', String(index));
        form.append('media', new Blob([await readChunk(offset, Math.min(CHUNK_BYTES, size - offset))]), 'chunk');
        await xFetch(env, 'POST', `${API}/media/upload/${id}/append`, { form });
    }
    let info = (await xFetch(env, 'POST', `${API}/media/upload/${id}/finalize`)).data?.processing_info;
    for (let tries = 0; info && info.state !== 'succeeded' && tries < 60; tries++) {
        if (info.state === 'failed') throw new Error(`X could not process the media: ${JSON.stringify(info.error || info)}`);
        await sleep(Math.min(Math.max(info.check_after_secs || 2, 1), 10) * 1000);
        info = (await xFetch(env, 'GET', `${API}/media/upload?command=STATUS&media_id=${id}`)).data?.processing_info;
    }
    if (info && info.state !== 'succeeded') throw new Error('X is still processing the video; gave up waiting');
    return id;
}

export async function postToX(env, text, mediaIds = [], replyToPostId = null) {
    requireKeys(env);
    const json = { text };
    if (mediaIds.length) json.media = { media_ids: mediaIds };
    if (replyToPostId) json.reply = { in_reply_to_tweet_id: String(replyToPostId) };
    return (await xFetch(env, 'POST', `${API}/tweets`, { json })).data.id;
}

// Markdown (with egg images and video tags) down to plain text for the prompt.
function plainText(markdown) {
    return String(markdown || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, 'an egg')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[#*_>`]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 3000);
}

function trimToLength(text, max) {
    text = text.replace(/\s+/g, ' ').trim();
    if (text.length <= max) return text;
    const cut = text.slice(0, max - 1);
    return cut.slice(0, cut.lastIndexOf(' ') > max / 2 ? cut.lastIndexOf(' ') : cut.length) + '…';
}

const WHAT = {
    dispatch: 'a new dispatch (blog post) from The Clucking Times',
    eggconomy: "this week's Eggconomy market report (deadpan financial news about the hens' egg output)",
    blotter: 'a new Palace Blotter entry (a police-blotter style incident report)',
    photo: 'a new photo from Hensington Palace, attached to the post',
    video: 'a new video from Hensington Palace, attached to the post'
};

async function writePost(env, kind, source, fallback) {
    try {
        const result = await generateJson(env, {
            title: 'Hensington Palace - X posts',
            temperature: 0.8,
            maxTokens: 300,
            system: `You are Clucky, royal correspondent for The Clucking Times, the newspaper of Hensington Palace (a backyard chicken flock in Lawrence, Kansas). Write one post for X announcing ${WHAT[kind]}.
- At most ${MAX_TEXT - 20} characters. A link is added after your text automatically; do not include a URL.
- Deadpan newspaper voice: report it straight, like a dry wire-service item, and let the absurdity of covering chickens as serious news carry the humor. At most one chicken pun. One emoji at most. No hashtags.
- No clickbait: no "Breaking!", "You won't believe", "Don't miss", "Get the full scoop", "Find out more", ALL-CAPS words, or exclamation-point hype. Don't announce that something is new ("A new photo...", "A new entry just dropped"); just report it.
- Keep the source's wording when it's quoted, including any profanity; don't add profanity of your own.
- Use only facts in the source; never invent hen behavior, numbers, or events. For photos and videos, describe only what the caption and tags say.
- Make people want to click through; do not summarize everything.
Respond with only a JSON object: {"text": string}`,
            user: source
        });
        if (result?.text) return trimToLength(String(result.text), MAX_TEXT);
    } catch (error) {
        console.log(`X post text for ${kind} fell back to the title: ${error.message}`);
    }
    return trimToLength(fallback, MAX_TEXT);
}

function describe(kind, item) {
    switch (kind) {
        case 'dispatch':
            return {
                source: `Title: ${item.title}\n\n${plainText(item.content)}`,
                fallback: `New from The Clucking Times: ${item.title}`,
                link: `${SITE_URL}/#blog/post-${item.id}`
            };
        case 'eggconomy':
            return {
                source: `Headline: ${item.headline}\n\n${plainText(item.body)}`,
                fallback: `Eggconomy market report: ${item.headline}`,
                link: `${SITE_URL}/#eggconomy/${item.week_start}`
            };
        case 'blotter':
            return {
                source: `Date: ${item.date}${item.time ? ` at ${item.time}` : ''}\nSuspect: ${item.suspect || 'unknown'}\nIncident: ${item.description}\nOutcome: ${item.outcome || 'pending'}`,
                fallback: `Palace Blotter: ${item.suspect ? `${item.suspect}. ` : ''}${item.description}`,
                link: `${SITE_URL}/#blog`
            };
        case 'photo':
        case 'video':
            return {
                source: `Caption: ${item.caption || '(none)'}\nChickens in it: ${item.chickens?.join(', ') || '(not tagged)'}\nDate: ${item.date}`,
                fallback: item.caption || `Fresh from Hensington Palace${item.chickens?.length ? `: ${item.chickens.join(', ')}` : ''}.`,
                link: `${SITE_URL}/#photos`
            };
        default:
            throw new Error(`Unknown post kind ${kind}`);
    }
}

// Post an update to X once (social_posts is keyed on kind + refKey). Never throws: failures are
// logged and saved on the social_posts row. Pass getMedia() to attach media; it returns media ids.
// Returns { status: 'posted' | 'failed' | 'skipped', error? }.
export async function shareOnX(env, kind, refKey, item, { getMedia } = {}) {
    const db = env.DB;
    let text = null;
    try {
        const claim = await db.prepare('INSERT OR IGNORE INTO social_posts (kind, ref_key) VALUES (?, ?)')
            .bind(kind, String(refKey)).run();
        if (!claim.meta.changes) return { status: 'skipped' };

        const { source, fallback, link } = describe(kind, item);
        text = `${await writePost(env, kind, source, fallback)} ${link}`;
        const mediaIds = getMedia ? await getMedia() : [];
        const postId = await postToX(env, text, mediaIds);
        await db.prepare("UPDATE social_posts SET text = ?, post_id = ?, status = 'posted' WHERE kind = ? AND ref_key = ?")
            .bind(text, postId, kind, String(refKey)).run();
        return { status: 'posted' };
    } catch (error) {
        console.log(`X post for ${kind} ${refKey} failed: ${error.message}`);
        await db.prepare("UPDATE social_posts SET text = ?, status = 'failed', error = ? WHERE kind = ? AND ref_key = ?")
            .bind(text, error.message.slice(0, 1000), kind, String(refKey)).run().catch(() => {});
        return { status: 'failed', error: error.message };
    }
}

// Photo or video from the admin upload. image: optional smaller JPEG made in the browser (photos
// over 5 MB can't go to X as-is). Videos are read from R2 in chunks so they never sit in memory.
export function shareMediaOnX(env, { photoId, mediaType, r2Key, size, contentType, image, item }) {
    const getMedia = async () => {
        if (mediaType === 'video') {
            return [await uploadMedia(env, {
                size, type: contentType, category: 'tweet_video',
                readChunk: async (offset, length) => {
                    const object = await env.PHOTOS.get(r2Key, { range: { offset, length } });
                    return object.arrayBuffer();
                }
            })];
        }
        if (!image || image.size > MAX_IMAGE_BYTES) throw new Error('Photo is too large for X (5 MB max) and no smaller copy was sent');
        const bytes = await image.arrayBuffer();
        return [await uploadMedia(env, {
            size: bytes.byteLength, type: image.type || 'image/jpeg', category: 'tweet_image',
            readChunk: async (offset, length) => bytes.slice(offset, offset + length)
        })];
    };
    return shareOnX(env, mediaType, photoId, item, { getMedia });
}
