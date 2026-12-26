# MythEngine release notes

## P33 — engine and client consolidation

- Preserved recent exchanges across chapter boundaries and separated turn preparation, narration, classification, persistence and recovery.
- Added migrations 0068–0070 for delivery agreements, private standing and rival preparation. Take a database and asset backup before updating. Older portable snapshots cannot represent all private records; unsupported operations are refused rather than silently dropping history.
- Retired unused generation services, workflow adapters and browser-cache wrappers. Kept both transcript URLs, Markdown wiki links and the active player-agency filter.
- Retired one-off campaign repair and seeding scripts. Their historical versions remain available through Git; they are not supported upgrade tools.

Verification on the integrated application snapshot: 87 planning/agency checks, 323 joined checks, 27 disposable PostgreSQL integration checks and 18 chapter lifecycle checks passed. Type checking and production build passed. Removing the agency filter in a disposable copy failed the regression test as expected. These were targeted checks, not an exhaustive or live-model test.
