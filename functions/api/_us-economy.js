import { getTodayCST } from './_flock.js';

// Real US figures from FRED (St. Louis Fed), compared with the flock's own. Refreshing needs the free
// FRED_API_KEY secret; without it the saved figures are used. (FRED's keyless CSV download blocks Workers.)
const SERIES = {
    growth: 'A191RL1Q225SBEA',   // real GDP, % change from the prior quarter, annualized
    unemployment: 'UNRATE',      // %, monthly
    eggs: 'APU0000708111',       // average price of a dozen Grade A large eggs, $, monthly
    trade: 'BOPGSTB',            // goods and services balance, $ millions, monthly
    vix: 'VIXCLS'                // stock market volatility index, daily close
};
const TIMEOUT_MS = 8000;
const CALM = ['Low', 'Moderate', 'High'];

// Newest observation holding a number ('.' marks a missing value). Expects newest first.
export function parseLatest(observations) {
    const row = (observations || []).find(({ value }) => value && Number.isFinite(Number(value)));
    return row ? { date: row.date, value: Number(row.value) } : null;
}

async function refresh(env, series, today) {
    const db = env.DB;
    const latest = await Promise.all(series.map(async id => {
        try {
            const query = new URLSearchParams({
                series_id: id, api_key: env.FRED_API_KEY, file_type: 'json', sort_order: 'desc', limit: '10'
            });
            const response = await fetch(`https://api.stlouisfed.org/fred/series/observations?${query}`, {
                signal: AbortSignal.timeout(TIMEOUT_MS)
            });
            const row = response.ok ? parseLatest((await response.json()).observations) : null;
            if (!row) console.error(`FRED ${id}: HTTP ${response.status}, no usable figure`);
            return row && { id, ...row };
        } catch (error) {
            console.error(`FRED ${id}: ${error.message}`);
            return null;
        }
    }));
    const updates = latest.filter(Boolean).map(row => db.prepare(`
        INSERT INTO us_indicators (series, date, value, fetched_on) VALUES (?, ?, ?, ?)
        ON CONFLICT (series) DO UPDATE SET date = excluded.date, value = excluded.value, fetched_on = excluded.fetched_on
    `).bind(row.id, row.date, row.value, today));
    if (updates.length) await db.batch(updates);
}

// Saved figures by name. Any not yet checked today are refreshed in the background, so the page
// never waits on FRED and a failed fetch leaves the last good figure in place.
export async function loadUsIndicators(context) {
    const db = context.env.DB;
    const today = getTodayCST();
    const { results } = await db.prepare('SELECT series, date, value, fetched_on FROM us_indicators').all();
    const saved = new Map(results.map(row => [row.series, row]));
    const stale = Object.values(SERIES).filter(id => saved.get(id)?.fetched_on !== today);
    if (stale.length && context.env.FRED_API_KEY) {
        context.waitUntil(refresh(context.env, stale, today).catch(error => console.error(`US indicators: ${error.message}`)));
    }
    return Object.fromEntries(Object.entries(SERIES).map(([name, id]) => {
        const row = saved.get(id);
        return [name, row ? { date: row.date, value: row.value } : null];
    }));
}

// Higher score wins; a missing figure on either side leaves the row unscored (null).
function winner(flock, us) {
    if (flock === null || us === null) return null;
    if (flock === us) return 'draw';
    return flock > us ? 'flock' : 'us';
}

// `flock`: { growth, employment, dozen_cost, trade_balance, volatility }, null where unknown.
export function buildScorecard(flock, us) {
    const vixLevel = us.vix ? (us.vix.value < 20 ? 'Low' : us.vix.value <= 30 ? 'Moderate' : 'High') : null;
    const employment = us.unemployment ? Math.round((100 - us.unemployment.value) * 10) / 10 : null;
    const negate = value => (value === null ? null : -value);
    const calm = level => (level === null ? null : -CALM.indexOf(level));
    // Eggs and dollars can't be measured against each other, so only surplus / balanced / deficit counts.
    const sign = value => (value === null ? null : Math.sign(value));

    const rows = [
        { key: 'growth', flock: flock.growth, us: us.growth?.value ?? null, as_of: us.growth?.date, score: value => value },
        { key: 'employment', flock: flock.employment, us: employment, as_of: us.unemployment?.date, score: value => value },
        { key: 'dozen', flock: flock.dozen_cost, us: us.eggs?.value ?? null, as_of: us.eggs?.date, score: negate },
        { key: 'trade', flock: flock.trade_balance, us: us.trade?.value ?? null, as_of: us.trade?.date, score: sign },
        { key: 'volatility', flock: flock.volatility, us: vixLevel, us_index: us.vix?.value ?? null, as_of: us.vix?.date, score: calm }
    ].map(({ score, ...row }) => ({ ...row, as_of: row.as_of || null, winner: winner(score(row.flock), score(row.us)) }));

    const count = side => rows.filter(row => row.winner === side).length;
    return { rows, flock: count('flock'), us: count('us'), draws: count('draw') };
}
