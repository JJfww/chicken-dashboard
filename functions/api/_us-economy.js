import { getTodayCST, reportDateFor } from './_flock.js';

// Real US figures compared with the flock's own, straight from the agencies that publish them:
//   Bureau of Labor Statistics (free BLS_API_KEY secret, renewed yearly): unemployment, egg prices.
//     Without a key the limit is 25 requests a day, shared with other Cloudflare sites, so it often fails
//   Bureau of Economic Analysis (free BEA_API_KEY secret): real GDP growth, trade balance
// Saved in us_figures and refreshed weekly. FRED has all of these too, but its terms forbid storing them.
const BLS_UNEMPLOYMENT = 'LNS14000000';
const BLS_EGGS = 'APU0000708111'; // average price of a dozen Grade A large eggs
const BLS_FIGURES = ['unemployment', 'eggs', 'volatility'];
const BEA_FIGURES = ['growth', 'trade'];
const VOLATILITY_MONTHS = 12;
const TIMEOUT_MS = 8000;
const ATTEMPTS = 3;
const RETRY_WAIT_MS = 4000;
const CALM = ['Low', 'Moderate', 'High'];

const toNumber = raw => {
    const text = String(raw ?? '').replace(/,/g, '').trim();
    return text && Number.isFinite(Number(text)) ? Number(text) : null;
};

// Spread relative to the average (standard deviation / mean).
export function spreadOf(values) {
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    if (!mean) return 0;
    return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length) / mean;
}

// One scale for hens and humans, so the volatility row compares like with like.
export function volatilityLevel(spread) {
    return spread < 0.35 ? 'Low' : spread < 0.7 ? 'Moderate' : 'High';
}

// BLS monthly rows as [{ period: '2026-11', value }], newest first, skipping months never published ('-').
function blsMonths(body, id) {
    const series = body?.Results?.series?.find(item => item.seriesID === id);
    return (series?.data || [])
        .filter(row => /^M(0[1-9]|1[0-2])$/.test(row.period))
        .map(row => ({ period: `${row.year}-${row.period.slice(1)}`, value: toNumber(row.value) }))
        .filter(row => row.value !== null)
        .sort((a, b) => b.period.localeCompare(a.period));
}

export function parseBls(body) {
    if (body?.status !== 'REQUEST_SUCCEEDED') throw new Error(`BLS: ${body?.message?.join(' ') || 'request failed'}`);
    const eggs = blsMonths(body, BLS_EGGS);
    const recent = eggs.slice(0, VOLATILITY_MONTHS);
    return {
        unemployment: blsMonths(body, BLS_UNEMPLOYMENT)[0],
        eggs: eggs[0],
        volatility: recent.length === VOLATILITY_MONTHS
            ? { period: recent[0].period, value: spreadOf(recent.map(row => row.value)) }
            : undefined
    };
}

// Newest BEA quarter ('2026Q3') among the rows `keep` accepts, scaled by `scale(row)`.
export function parseBea(body, keep, scale = () => 1) {
    const results = body?.BEAAPI?.Results;
    const result = Array.isArray(results) ? results[0] : results;
    const error = result?.Error || body?.BEAAPI?.Error;
    if (error) throw new Error(`BEA: ${error.APIErrorDescription || 'request failed'}`);
    const rows = [].concat(result?.Data || [])
        .filter(row => /^\d{4}Q[1-4]$/.test(row.TimePeriod) && keep(row) && toNumber(row.DataValue) !== null)
        .sort((a, b) => b.TimePeriod.localeCompare(a.TimePeriod));
    return rows.length ? { period: rows[0].TimePeriod, value: toNumber(rows[0].DataValue) * scale(rows[0]) } : undefined;
}

// BEA often answers 503 for a few seconds, so server errors get two more tries.
async function fetchJson(url, options = {}) {
    let response;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        response = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (response.status < 500 || attempt === ATTEMPTS) break;
        await new Promise(resolve => setTimeout(resolve, RETRY_WAIT_MS));
    }
    if (!response.ok) throw new Error(`${new URL(url).hostname}: HTTP ${response.status}`);
    return response.json();
}

async function fetchBls(key) {
    return parseBls(await fetchJson(`https://api.bls.gov/publicAPI/${key ? 'v2' : 'v1'}/timeseries/data/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seriesid: [BLS_UNEMPLOYMENT, BLS_EGGS], ...(key && { registrationkey: key }) })
    }));
}

function fetchBea(key, today, params) {
    const year = Number(today.slice(0, 4));
    const query = new URLSearchParams({
        UserID: key, method: 'GetData', ResultFormat: 'JSON', Year: `${year - 1},${year}`, ...params
    });
    return fetchJson(`https://apps.bea.gov/api/data/?${query}`);
}

// Table 1.1.1, line 1: % change in real GDP from the prior quarter, annual rate.
async function fetchGrowth(key, today) {
    const body = await fetchBea(key, today, { DataSetName: 'NIPA', TableName: 'T10101', Frequency: 'Q' });
    return { growth: parseBea(body, row => String(row.LineNumber) === '1') };
}

// Balance on goods and services for the quarter, in dollars.
async function fetchTrade(key, today) {
    const body = await fetchBea(key, today, {
        DataSetName: 'ITA', Indicator: 'BalGdsServ', AreaOrCountry: 'AllCountries', Frequency: 'QSA'
    });
    return { trade: parseBea(body, () => true, row => 10 ** Number(row.UNIT_MULT ?? 6)) };
}

async function refresh(env, today, dueBefore) {
    const db = env.DB;
    const wanted = [...BLS_FIGURES, ...(env.BEA_API_KEY ? BEA_FIGURES : [])];
    // Claim the figures first: one attempt a day, however many visitors arrive at once.
    const { results } = await db.prepare(`
        UPDATE us_figures SET tried_on = ?
        WHERE fetched_on < ? AND tried_on != ? AND name IN (${wanted.map(() => '?').join(', ')})
        RETURNING name
    `).bind(today, dueBefore, today, ...wanted).all();
    const claimed = new Set(results.map(row => row.name));

    const jobs = [];
    if (BLS_FIGURES.some(name => claimed.has(name))) jobs.push(fetchBls(env.BLS_API_KEY));
    if (claimed.has('growth')) jobs.push(fetchGrowth(env.BEA_API_KEY, today));
    if (claimed.has('trade')) jobs.push(fetchTrade(env.BEA_API_KEY, today));

    const updates = [];
    for (const outcome of await Promise.allSettled(jobs)) {
        if (outcome.status === 'rejected') {
            console.error(`US figures: ${outcome.reason.message}`);
            continue;
        }
        for (const [name, figure] of Object.entries(outcome.value)) {
            if (!figure) {
                console.error(`US figures: no usable ${name} figure`);
                continue;
            }
            updates.push(db.prepare('UPDATE us_figures SET period = ?, value = ?, fetched_on = ? WHERE name = ?')
                .bind(figure.period, figure.value, today, name));
        }
    }
    if (updates.length) await db.batch(updates);
}

// Saved figures by name. The first visit on or after Friday (normally the scheduler's 6 AM request)
// refreshes them in the background, retrying daily after a failure; until then the last good ones stay.
export async function loadUsFigures(context) {
    const today = getTodayCST();
    const dueBefore = reportDateFor(today);
    const { results } = await context.env.DB.prepare('SELECT name, period, value, fetched_on, tried_on FROM us_figures').all();
    if (results.some(row => row.fetched_on < dueBefore && row.tried_on !== today)) {
        context.waitUntil(refresh(context.env, today, dueBefore).catch(error => console.error(`US figures: ${error.message}`)));
    }
    return Object.fromEntries(results.map(row => [row.name, { period: row.period, value: row.value, fetched_on: row.fetched_on }]));
}

// Higher score wins; a missing figure on either side leaves the row unscored (null).
function winner(flock, us) {
    if (flock === null || us === null) return null;
    if (flock === us) return 'draw';
    return flock > us ? 'flock' : 'us';
}

// `flock`: { growth, employment, dozen_cost, trade_balance, volatility }, null where unknown.
export function buildScorecard(flock, us) {
    const volatility = us.volatility ? volatilityLevel(us.volatility.value) : null;
    const employment = us.unemployment ? Math.round((100 - us.unemployment.value) * 10) / 10 : null;
    const negate = value => (value === null ? null : -value);
    const calm = level => (level === null ? null : -CALM.indexOf(level));
    // Eggs and dollars can't be measured against each other, so only surplus / balanced / deficit counts.
    const sign = value => (value === null ? null : Math.sign(value));

    const rows = [
        { key: 'growth', flock: flock.growth, us: us.growth?.value ?? null, as_of: us.growth?.period, score: value => value },
        { key: 'employment', flock: flock.employment, us: employment, as_of: us.unemployment?.period, score: value => value },
        { key: 'dozen', flock: flock.dozen_cost, us: us.eggs?.value ?? null, as_of: us.eggs?.period, score: negate },
        { key: 'trade', flock: flock.trade_balance, us: us.trade?.value ?? null, as_of: us.trade?.period, score: sign },
        { key: 'volatility', flock: flock.volatility, us: volatility, as_of: us.volatility?.period, score: calm }
    ].map(({ score, ...row }) => ({ ...row, as_of: row.as_of || null, winner: winner(score(row.flock), score(row.us)) }));

    const count = side => rows.filter(row => row.winner === side).length;
    // BLS asks that the date its data was retrieved be shown.
    return { rows, retrieved: us.eggs?.fetched_on || null, flock: count('flock'), us: count('us'), draws: count('draw') };
}
