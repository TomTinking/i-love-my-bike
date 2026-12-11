# I Love My Bike — Progressive Web App Plan

A shared, single-registration asset registry starting with bicycles and architected to generalize to any serialized high-value asset (e-bikes, instruments, cameras, tools, watches).

---

## 1. Core Concept & Value Proposition

Most theft registries fail because they are fragmented or purely reactive (owners only sign up *after* a theft). **I Love My Bike** flips the model into a **shared, single-owner provenance ledger**:

- **One Active Record per Serial:** A bicycle's canonical serial number can only exist **once** as an active registration (`UNIQUE(canonical_serial)`).
- **Unique Ownership Key (`serial + surname`):** Combining the normalized serial number with the owner's surname creates a deterministic, verifiable ownership fingerprint (`SHA-256(canonical_serial + "::" + normalized_surname)`).
- **Transfer-Only Lifecycle:** Once registered, a bike cannot be re-registered by someone else. Ownership changes only through an explicit **Transfer** initiated by the verified current owner (or an evidenced **Dispute Re-Key**).
- **Pre-Purchase Deterrence:** Before buying secondhand, a buyer checks the exact serial number. If it is **Owned**, **In Probation**, **Disputed**, or **Reported Stolen**, the buyer is immediately warned.

---

## 2. Asset Lifecycle & Anti-Squatting State Machine

```mermaid
stateDiagram-v2
    [*] --> Unregistered
    Unregistered --> OwnedProbation : "Register Tier 1 or 2 (7-day transfer lock)"
    Unregistered --> OwnedVerified : "Register Tier 3 (Receipt / Dealer POS)"
    OwnedProbation --> OwnedVerified : "7 days elapsed or receipt uploaded"
    OwnedVerified --> OwnedVerified : "Owner transfers to buyer surname (new key)"
    OwnedProbation --> ReportedStolen : "Owner flags stolen"
    OwnedVerified --> ReportedStolen : "Owner flags stolen (+ crime ref)"
    ReportedStolen --> OwnedVerified : "Owner marks recovered"
    OwnedProbation --> Disputed : "Claimant opens ownership challenge"
    OwnedVerified --> Disputed : "Claimant opens ownership challenge"
    Disputed --> OwnedVerified : "Challenge approved (atomic re-key) or rejected"
```

---

## 3. Anti-Squatting Architecture (While Preserving a Single Unique ID)

Uniqueness is enforced at the database layer (`UNIQUE(canonical_serial)`), while trust is separated into **Verification Tiers** and **guarded transitions**:

### A. Verification Tiers
| Tier | Proof Provided | Public Lookup Signal | Dispute Weight |
|---|---|---|---|
| **Tier 1 — Self-Declared** | Serial + surname only | *"Registered · Unverified"* + timestamp | Weakest — easily overturned |
| **Tier 2 — Possession-Verified** | Live camera photo of frame serial stamp + bike photo | *"Frame Photo Verified"* | Medium |
| **Tier 3 — Purchase-Verified** | Retail receipt/invoice ref (or dealer point-of-sale mint) | *"Purchase Verified"* | Highest — supersedes lower tiers & skips transfer probation |

### B. 7-Day Transfer Probation Lock
- Newly registered **Tier 1** and **Tier 2** bikes enter a 7-day cooling-off period (`transfer_unlock_at = registered_at + 7 days`).
- During probation, **ownership transfers are blocked** and public lookups display a warning badge. A thief cannot steal an unregistered bike, register it, and immediately perform an "official transfer" to a buyer the same day.
- Uploading a Tier 3 purchase receipt immediately graduates the bike out of probation.

### C. Rate Limits, Quotas & Sequential Pattern Detection
- **Account Quotas:** Personal accounts are capped (e.g., 5 active registrations per account in the prototype; bike shops use a verified dealer role).
- **Sequential Squatting Guard:** If an account attempts to register multiple serials sharing the same prefix with consecutive numeric suffixes (e.g., `WTU324C0198` → `WTU324C0199`), the API rejects the registration as suspected bulk squatting.
- **Exact-Match Lookup:** Public lookups require an exact serial match (no wildcard or browsable directory in production) and are rate-limited to prevent scanning for unregistered gaps.

### D. Challenge & Atomic Re-Key (Zero Duplicate Active IDs)
- When a rightful owner discovers their bike was squatted, they open a claim in `ownership_challenges` rather than creating a second bike record.
- The single active `assets` row flips to `status = 'disputed'` (immediately warning any buyer not to purchase).
- If the claimant provides superior evidence (e.g., Tier 3 retail receipt matching the frame serial), resolution executes in a single **SQLite/PostgreSQL ACID transaction**:
  1. Revokes the squatter's `ownership_key_hash`.
  2. Re-keys that exact same `canonical_serial` row to the rightful owner's surname + verified tier.
  3. Appends an immutable `dispute_reassigned` entry to `ownership_events`.

### E. Verified Unique Users (1 Human = 1 Account)
- **Zero Raw ID Storage:** Users verify once via eID/KYC (government ID + selfie) or KYB (for bike shops). The backend computes a one-way `identity_nullifier = HMAC-SHA256(pepper, country::id_type::normalized_doc_id)` and `phone_hash = HMAC-SHA256(pepper, e164_phone)` (rejecting VoIP/burner numbers), then discards the raw ID immediately.
- **Sybil Resistance:** `UNIQUE(identity_nullifier)` and `UNIQUE(phone_hash)` prevent creating multiple throwaway accounts to bypass personal quotas or spam disputes.
- **Locked Legal Surname:** Each account's `verified_surname` is locked from ID verification and automatically feeds every `serial + surname` ownership key.
- **Verified-to-Verified Transfers:** Public serial lookups stay anonymous and frictionless, while registering, transferring, and disputing require a verified Passkey session—and transfers move directly to the buyer's verified handle (`ILMB-ALVARE-06`).

---

## 4. SQLite Testing Backend & Schema (Upgradeable to PostgreSQL)

For prototyping and local validation, **SQLite** (via Node.js 22 built-in `node:sqlite`) gives true ACID transactions, `FOREIGN KEY` enforcement, and `UNIQUE` constraints on both `canonical_serial` and `identity_nullifier`—mapping almost 1-to-1 to PostgreSQL for production.

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE users (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  handle               TEXT NOT NULL UNIQUE,      -- shareable verified buyer/seller handle
  identity_nullifier   TEXT NOT NULL UNIQUE,      -- HMAC-SHA256(pepper, verified ID) — 1 human = 1 row
  phone_hash           TEXT NOT NULL UNIQUE,      -- blocks duplicate mobile numbers
  given_name           TEXT NOT NULL,
  verified_surname     TEXT NOT NULL,             -- locked surname bound to all bike keys
  surname_hint         TEXT NOT NULL,
  account_role         TEXT NOT NULL CHECK (account_role IN ('personal', 'dealer')),
  verification_method  TEXT NOT NULL CHECK (verification_method IN ('eid_kyc', 'phone_card_mvp', 'dealer_kyb')),
  passkey_id           TEXT NOT NULL UNIQUE,
  verified_at          TEXT NOT NULL
);

CREATE TABLE assets (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  category            TEXT NOT NULL DEFAULT 'bicycle',
  canonical_serial    TEXT NOT NULL UNIQUE,       -- enforces single registration
  raw_serial          TEXT NOT NULL,
  owner_user_id       INTEGER NOT NULL REFERENCES users(id),
  ownership_key       TEXT NOT NULL,              -- SHA-256(serial + verified_surname)
  owner_surname_hint  TEXT NOT NULL,              -- privacy-masked e.g. "P***"
  status              TEXT NOT NULL CHECK (status IN ('owned', 'stolen', 'disputed')),
  verification_tier   INTEGER NOT NULL CHECK (verification_tier IN (1, 2, 3)),
  frame_photo_ref     TEXT DEFAULT '',
  receipt_ref         TEXT DEFAULT '',
  transfer_unlock_at  TEXT NOT NULL,              -- ISO timestamp; +7d for Tier 1/2, immediate for Tier 3
  make                TEXT NOT NULL,
  model               TEXT NOT NULL,
  color               TEXT DEFAULT '',
  year                INTEGER,
  notes               TEXT DEFAULT '',
  crime_ref           TEXT DEFAULT '',
  stolen_location     TEXT DEFAULT '',
  registered_at       TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE ownership_events (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id            INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  event_type          TEXT NOT NULL CHECK (
                        event_type IN (
                          'registered', 'transferred', 'reported_stolen',
                          'recovered', 'tier_upgraded', 'dispute_opened',
                          'dispute_reassigned', 'dispute_rejected'
                        )
                      ),
  previous_key        TEXT,
  new_key             TEXT NOT NULL,
  owner_hint          TEXT NOT NULL,
  note                TEXT DEFAULT '',
  created_at          TEXT NOT NULL
);

CREATE TABLE ownership_challenges (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id              INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  claimant_user_id      INTEGER NOT NULL REFERENCES users(id),
  claimant_surname_hint TEXT NOT NULL,
  claimant_key          TEXT NOT NULL,            -- SHA-256(serial + claimant.verified_surname)
  evidence_tier         INTEGER NOT NULL CHECK (evidence_tier IN (1, 2, 3)),
  receipt_ref           TEXT DEFAULT '',
  photo_ref             TEXT DEFAULT '',
  reason                TEXT NOT NULL,
  prior_asset_status    TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('open', 'approved', 'rejected')),
  resolution_note       TEXT DEFAULT '',
  created_at            TEXT NOT NULL,
  resolved_at           TEXT
);
```

---

## 5. REST API Contract (Testing Server)

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/lookup?serial=...` | `GET` | Exact-match serial check returning status, verification tier, probation state, masked owner, and provenance ledger |
| `/api/register` | `POST` | Enforces `UNIQUE(canonical_serial)`, account quota, sequential-serial guard, verification tier, and 7-day probation |
| `/api/verify-owner` | `POST` | Validates `SHA-256(serial + surname)` against active ownership key |
| `/api/transfer` | `POST` | Re-keys bicycle to buyer's surname (blocked if in probation or disputed) |
| `/api/theft` | `POST` | Toggles `stolen` / `owned` status with optional crime ref & location |
| `/api/upgrade-tier` | `POST` | Upgrades an active registration to Tier 2 (frame photo) or Tier 3 (receipt, clears probation) |
| `/api/disputes` | `POST` | Opens an ownership challenge and locks the single active record to `disputed` |
| `/api/disputes/:id/resolve` | `POST` | Approves (atomic re-key to claimant) or rejects (restores prior status) an open challenge |
| `/api/registry` | `GET` | Testing/Admin inspector listing SQLite rows and open challenges (disabled in production) |
| `/api/reset` | `POST` | Restores demo SQLite seed data |

---

## 6. Phased Implementation Roadmap

1. **Phase 1 — SQLite Prototype + Anti-Squatting Engine (Built Now)**
   - Real SQLite persistence (`node:sqlite`), REST API, PWA offline shell (`manifest.json` + `sw.js`).
   - Unique `serial + surname` SHA-256 ownership keys, Verification Tiers 1–3, 7-day probation lock, sequential-serial & quota guards, and Challenge & Atomic Re-Key dispute resolution.
2. **Phase 2 — Cloud PostgreSQL, Auth & Real Media Verification**
   - Migrate SQLite schema to managed PostgreSQL with server-side peppered keys.
   - Add Passkey / magic-link authentication, QR-code in-person transfer handoff, live camera OCR serial verification, and object storage for frame & receipt images.
3. **Phase 3 — Ecosystem & Multi-Asset Expansion**
   - Bike shop / manufacturer point-of-sale genesis registration API.
   - Police / insurer lookup portal and expanding `category` beyond bicycles (`e-bike`, `guitar`, `camera`, `watch`, `power_tool`).
