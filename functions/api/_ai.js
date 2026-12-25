// The OpenRouter model for all site writing (dispatches, reports, recipes, chat, quick entry, X posts).
// gemini-2.5-flash was retired in Dec 2026 and every AI feature failed with a 404; change it here.
export const AI_MODEL = 'google/gemini-3.8-flash';

// Request fields for AI_MODEL. It thinks before answering, and that reasoning counts against
// max_tokens, so keep reasoning light and add headroom on top of the answer length wanted.
export function aiFields(answerTokens) {
    return {
        model: AI_MODEL,
        max_tokens: answerTokens + 2000,
        reasoning: { effort: 'low', exclude: true }
    };
}

// Ask OpenRouter for a JSON object and parse it.
export async function generateJson(env, { title, system, user, temperature = 0.9, maxTokens = 1500 }) {
    if (!env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY is not set');
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${env.OPENROUTER_API_KEY}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://chicken-dashboard.pages.dev',
            'X-Title': title
        },
        body: JSON.stringify({
            ...aiFields(maxTokens),
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: user }
            ],
            response_format: { type: 'json_object' },
            temperature
        })
    });
    if (!response.ok) throw new Error(`OpenRouter API error (${response.status}): ${await response.text()}`);
    const data = await response.json();
    const content = (data?.choices?.[0]?.message?.content || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    return JSON.parse(content);
}
