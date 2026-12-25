import { requireSession } from './_auth.js';
import { jsonResponse } from './_flock.js';
import { postToX } from './_x.js';

// GET /api/x-posts (protected) -> recent posts sent to X, newest first
export async function onRequestGet(context) {
    const authError = await requireSession(context.request, context.env);
    if (authError) return authError;
    try {
        const { results } = await context.env.DB.prepare(`
            SELECT id, kind, ref_key, text, post_id, status, error, created_at
            FROM social_posts ORDER BY id DESC LIMIT 20
        `).all();
        return jsonResponse(results);
    } catch (error) {
        return jsonResponse({ error: error.message }, 500);
    }
}

// POST /api/x-posts (protected) { reply_to, text } -> posts text on X as a reply to the
// social_posts row reply_to (used for corrections); recorded as kind 'correction'
export async function onRequestPost(context) {
    const authError = await requireSession(context.request, context.env);
    if (authError) return authError;
    try {
        const { reply_to: replyTo, text } = await context.request.json();
        const body = String(text || '').trim();
        if (!body) return jsonResponse({ error: 'Write the correction first' }, 400);
        if (body.length > 280) return jsonResponse({ error: 'X allows 280 characters' }, 400);
        const db = context.env.DB;
        const original = await db.prepare("SELECT post_id FROM social_posts WHERE id = ? AND status = 'posted'").bind(replyTo).first();
        if (!original?.post_id) return jsonResponse({ error: 'That post is not on X' }, 404);

        const postId = await postToX(context.env, body, [], original.post_id);
        await db.prepare(`
            INSERT INTO social_posts (kind, ref_key, text, post_id, status) VALUES ('correction', ?, ?, ?, 'posted')
        `).bind(`${replyTo}-${Date.now()}`, body, postId).run();
        return jsonResponse({ success: true, post_id: postId });
    } catch (error) {
        return jsonResponse({ error: error.message }, 500);
    }
}
