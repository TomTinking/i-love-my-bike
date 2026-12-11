# I Love My Bike — Progressive Web App (SQLite Prototype)

A shared, single-registration bicycle ownership registry built as an installable **Progressive Web App (PWA)** backed by **SQLite** (via Node.js 22 built-in `node:sqlite`, zero external dependencies).

## Core Guarantees

1. **One Active Record per Bicycle (`UNIQUE(canonical_serial)`):** Serial numbers are normalized (uppercase, stripped of spaces/hyphens) and locked globally in SQLite. No duplicate registrations are allowed.
2. **Verified Unique Users (`UNIQUE(identity_nullifier)` & `UNIQUE(phone_hash)`):** Users verify once via simulated eID/KYC or Dealer KYB. Raw document numbers are hashed via `HMAC-SHA256` into a one-way nullifier and discarded immediately; disposable/VoIP phone numbers are rejected.
3. **Locked Legal Surname Ownership Keys:** Every ownership key is computed as `SHA-256(canonical_serial + "::" + verified_surname)` from the user's verified surname—preventing fake-name squatting.
4. **Anti-Squatting Defenses:**
   - **Verification Tiers (1–3):** Self-Declared (Tier 1), Frame Photo Verified (Tier 2), and Purchase-Verified / Dealer POS (Tier 3).
   - **7-Day Transfer Probation:** New Tier 1 & Tier 2 registrations lock transfers for 7 days (preventing same-day thief resale) unless upgraded to Tier 3 with receipt proof.
   - **Personal Quota & Sequential Pattern Guard:** Personal verified accounts cap at 5 bikes and block consecutive serial-range scraping; KYB bike shops can mint Tier 3 stock directly.
   - **Challenge & Atomic Re-Key:** Rightful owners can dispute a squatted serial without creating a duplicate row—freezing transfers (`disputed`) and atomically re-keying the single unique serial upon verified proof.
5. **Verified-to-Verified Transfers:** Public serial lookups require no login; transferring ownership requires the seller's verified session and the buyer's verified handle (e.g., `ILMB-ALVARE-06`).

## Running Locally

Requires **Node.js >= 22.5** (for built-in `node:sqlite`).

```bash
# Run the full automated SQLite + anti-squatting test suite
npm test

# Start the live SQLite-backed PWA server (defaults to port 3456)
npm start
```

### Environment Variables
- `PORT` — HTTP port (default: `3456`)
- `ILMB_DB_PATH` — Path to SQLite database file (default: `./registry.db`)
- `ILMB_PEPPER` — Server HMAC secret pepper for hashing user identity nullifiers and phone numbers

## Project Structure

- `db.js` — SQLite schema (`users`, `assets`, `ownership_events`, `ownership_challenges`), ACID transactions, and anti-squatting domain logic.
- `server.js` — Zero-dependency HTTP server for static PWA files and `/api/*` REST endpoints.
- `index.html`, `styles.css`, `app.js` — Responsive PWA frontend wired to the SQLite API.
- `manifest.json`, `sw.js`, `icon.svg` — Installable PWA web manifest and offline shell service worker.
- `test.js` — Automated integration test suite verifying uniqueness, verified users, probation lock, sequential squatting detection, and atomic dispute re-keying.
