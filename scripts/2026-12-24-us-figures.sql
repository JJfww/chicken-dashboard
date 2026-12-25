-- US figures for the Eggconomy's "Hensington vs. The United States" scorecard, from the Bureau of Labor
-- Statistics and Bureau of Economic Analysis. Replaces us_indicators, whose FRED source forbids storage.
-- Refreshed weekly by functions/api/_us-economy.js; seeded with what the agencies had published on 2026-12-24.
CREATE TABLE IF NOT EXISTS us_figures (
    name TEXT PRIMARY KEY,         -- growth | unemployment | eggs | trade | volatility
    period TEXT NOT NULL,          -- what the figure covers: 2026-11 (month) or 2026Q3 (quarter)
    value REAL NOT NULL,           -- %, %, $ per dozen, $, and spread/mean of 12 months of egg prices
    fetched_on TEXT NOT NULL,      -- Central date of the last successful fetch
    tried_on TEXT NOT NULL         -- Central date of the last attempt (one a day at most)
);
INSERT OR IGNORE INTO us_figures (name, period, value, fetched_on, tried_on) VALUES
    ('growth', '2026Q3', 4.3, '2026-12-24', '2026-12-24'),
    ('unemployment', '2026-11', 4.0, '2026-12-24', '2026-12-24'),
    ('eggs', '2026-11', 2.301, '2026-12-24', '2026-12-24'),
    ('trade', '2026Q3', -298703000000, '2026-12-24', '2026-12-24'),
    ('volatility', '2026-11', 0.0702, '2026-12-24', '2026-12-24');
DROP TABLE IF EXISTS us_indicators;
