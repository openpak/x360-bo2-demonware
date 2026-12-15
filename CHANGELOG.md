# Changelog — x360-bo2-demonware

Generated from git history on 2026-11-04. `git log` stays the source
of truth; this file is the readable summary.

## v0.1.2 — 2026-12-15

- Bind Demonware sessions to the owning TCP `BBConnection` instance so a second unverified connection claiming a victim's XUID cannot overwrite live sessions or evict them on disconnect.
- Enforce owner checks on `DWSessionRepository.create` and `DWSessionRepository.update`.
- Preserve stored session `intFields[1..7]` in `searchSessions` responses instead of overwriting them with searcher filter values, and enforce NAT compatibility gating (`strict x strict` and `strict x moderate` refused across distinct networks, with same-LAN exception and fail-open on unknown).
- Implement `leaveSession` (op=3) to remove only the calling connection/member and clean up the session when empty.

## v0.1.0 — 2026-11-04

- docs: README + protocol + deploy only; PRDs move to openpak/prds
- docs: drop time-stamped status notes
- docs: standardise README and docs layout
- docs: defer BO2 integration to game-server phase
- Migrate to json
- Build v2.0.0
- Init v0.0.1
- Initial commit
