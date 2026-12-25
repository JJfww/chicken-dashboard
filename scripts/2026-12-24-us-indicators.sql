-- Latest US economic figures for the Eggconomy's "Hensington vs. The United States" scorecard.
-- One row per FRED series, refreshed daily by functions/api/_us-economy.js. Seeded with the
-- figures published as of 2026-12-24 so the scorecard works even if FRED can't be reached.
CREATE TABLE IF NOT EXISTS us_indicators (
    series TEXT PRIMARY KEY,       -- FRED series id
    date TEXT NOT NULL,            -- period the figure covers (first day of the month/quarter)
    value REAL NOT NULL,
    fetched_on TEXT NOT NULL       -- Central date of the last successful fetch
);
INSERT OR IGNORE INTO us_indicators (series, date, value, fetched_on) VALUES
    ('A191RL1Q225SBEA', '2026-07-01', 4.3, '2026-12-23'),
    ('UNRATE', '2026-11-01', 4.0, '2026-12-23'),
    ('APU0000708111', '2026-11-01', 2.301, '2026-12-23'),
    ('BOPGSTB', '2026-10-01', -120267, '2026-12-23'),
    ('VIXCLS', '2026-12-23', 15.68, '2026-12-23');
