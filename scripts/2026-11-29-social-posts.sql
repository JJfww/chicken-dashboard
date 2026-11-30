-- Posts sent to X (@cluckingtimes). One row per published item (kind + ref_key), so the
-- same dispatch, recipe, market report, or blotter entry is never posted twice.
CREATE TABLE IF NOT EXISTS social_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,            -- dispatch | eggconomy | blotter | photo | video
    ref_key TEXT NOT NULL,         -- blog post id, report week_start, blotter id, or photo id
    text TEXT,
    post_id TEXT,                  -- X's id for the post
    status TEXT NOT NULL DEFAULT 'pending',  -- pending | posted | failed
    error TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (kind, ref_key)
);
