'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PROBATION_DAYS = 7;
const MAX_PERSONAL_QUOTA = 5;
const SERVER_PEPPER = process.env.ILMB_PEPPER || 'ilmb-dev-pepper-rotate-in-prod-v1';

class RegistryError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'RegistryError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function normalizeSerial(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeSurname(raw) {
  return String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  return digits.startsWith('+') ? digits : '+' + digits;
}

function normalizeDocId(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeHandle(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

function maskSurname(surname) {
  const clean = String(surname || '').trim();
  if (!clean) return '***';
  return clean[0].toUpperCase() + '*'.repeat(Math.max(2, clean.length - 1));
}

function hmacHex(value) {
  return crypto.createHmac('sha256', SERVER_PEPPER).update(value).digest('hex');
}

function computeIdentityNullifier(country, idType, docId) {
  const c = String(country || 'US').trim().toUpperCase();
  const t = String(idType || 'passport').trim().toLowerCase();
  const d = normalizeDocId(docId);
  if (d.length < 5) return '';
  const hex = hmacHex(`ID::${c}::${t}::${d}`);
  return `NULL-${hex.slice(0, 12).toUpperCase()}`;
}

function computePhoneHash(rawPhone) {
  const p = normalizePhone(rawPhone);
  const digitsOnly = p.replace(/\D/g, '');
  if (digitsOnly.length < 8) return '';
  return `PH-${hmacHex(`PHONE::${p}`).slice(0, 12).toUpperCase()}`;
}

function isBlockedVoipPhone(rawPhone) {
  const digits = normalizePhone(rawPhone).replace(/\D/g, '');
  // Simulated carrier lookup rejecting common burner/VoIP test ranges
  return digits.includes('55501') || digits.startsWith('1800') || digits.startsWith('1900') || /^(\d)\1{7,}$/.test(digits);
}

function computeOwnershipKey(rawSerial, rawSurname) {
  const serial = normalizeSerial(rawSerial);
  const surname = normalizeSurname(rawSurname);
  if (!serial || !surname) return '';
  const hex = crypto
    .createHash('sha256')
    .update(`ILMB::${serial}::${surname}`)
    .digest('hex');
  return `ILMB-${hex.slice(0, 8).toUpperCase()}-${hex.slice(8, 16).toUpperCase()}`;
}

function splitSerialSequence(canonicalSerial) {
  const m = canonicalSerial.match(/^([A-Z0-9]*?)(\d{3,})([A-Z]?)$/);
  if (!m) return null;
  return {
    prefix: m[1],
    number: Number.parseInt(m[2], 10),
    suffix: m[3]
  };
}

function tierLabel(tier) {
  if (tier === 3) return 'Tier 3 · Purchase Verified';
  if (tier === 2) return 'Tier 2 · Frame Photo Verified';
  return 'Tier 1 · Self-Declared (Unverified)';
}

function addDaysIso(baseIso, days) {
  const d = new Date(baseIso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString();
}

function generateHandle(surname, suffixSeed) {
  const clean = String(surname || 'USER').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 7) || 'USER';
  const code = String(suffixSeed || crypto.randomBytes(2).toString('hex')).toUpperCase().slice(0, 4);
  return `ILMB-${clean}-${code}`;
}

function createRegistry(dbPath = path.join(__dirname, 'registry.db'), options = {}) {
  const probationDays = options.probationDays ?? PROBATION_DAYS;
  const maxPersonalQuota = options.maxPersonalQuota ?? MAX_PERSONAL_QUOTA;

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');

  // If upgrading an earlier schema without `users`, migrate cleanly for testing
  const hasUsersTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'")
    .get();
  if (!hasUsersTable) {
    db.exec('DROP TABLE IF EXISTS ownership_challenges; DROP TABLE IF EXISTS ownership_events; DROP TABLE IF EXISTS assets;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      handle               TEXT NOT NULL UNIQUE,
      identity_nullifier   TEXT NOT NULL UNIQUE,
      phone_hash           TEXT NOT NULL UNIQUE,
      given_name           TEXT NOT NULL,
      verified_surname     TEXT NOT NULL,
      surname_hint         TEXT NOT NULL,
      account_role         TEXT NOT NULL CHECK (account_role IN ('personal', 'dealer')),
      verification_method  TEXT NOT NULL CHECK (verification_method IN ('eid_kyc', 'phone_card_mvp', 'dealer_kyb')),
      passkey_id           TEXT NOT NULL UNIQUE,
      verified_at          TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assets (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      category            TEXT NOT NULL DEFAULT 'bicycle',
      canonical_serial    TEXT NOT NULL UNIQUE,
      raw_serial          TEXT NOT NULL,
      owner_user_id       INTEGER NOT NULL REFERENCES users(id),
      ownership_key       TEXT NOT NULL,
      owner_surname_hint  TEXT NOT NULL,
      status              TEXT NOT NULL CHECK (status IN ('owned', 'stolen', 'disputed')),
      verification_tier   INTEGER NOT NULL CHECK (verification_tier IN (1, 2, 3)),
      frame_photo_ref     TEXT NOT NULL DEFAULT '',
      frame_photo_data    TEXT NOT NULL DEFAULT '',
      receipt_ref         TEXT NOT NULL DEFAULT '',
      transfer_unlock_at  TEXT NOT NULL,
      make                TEXT NOT NULL,
      model               TEXT NOT NULL,
      color               TEXT NOT NULL DEFAULT '',
      year                INTEGER,
      notes               TEXT NOT NULL DEFAULT '',
      crime_ref           TEXT NOT NULL DEFAULT '',
      stolen_location     TEXT NOT NULL DEFAULT '',
      registered_at       TEXT NOT NULL,
      updated_at          TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ownership_events (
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
      note                TEXT NOT NULL DEFAULT '',
      created_at          TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ownership_challenges (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id              INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      claimant_user_id      INTEGER NOT NULL REFERENCES users(id),
      claimant_surname_hint TEXT NOT NULL,
      claimant_key          TEXT NOT NULL,
      evidence_tier         INTEGER NOT NULL CHECK (evidence_tier IN (1, 2, 3)),
      receipt_ref           TEXT NOT NULL DEFAULT '',
      photo_ref             TEXT NOT NULL DEFAULT '',
      reason                TEXT NOT NULL,
      prior_asset_status    TEXT NOT NULL,
      status                TEXT NOT NULL CHECK (status IN ('open', 'approved', 'rejected')),
      resolution_note       TEXT NOT NULL DEFAULT '',
      created_at            TEXT NOT NULL,
      resolved_at           TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_events_asset_id ON ownership_events(asset_id);
    CREATE INDEX IF NOT EXISTS idx_challenges_asset_id ON ownership_challenges(asset_id);
    CREATE INDEX IF NOT EXISTS idx_assets_owner_user ON assets(owner_user_id);
  `);

  function withTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {}
      throw err;
    }
  }

  function hydrateUser(row) {
    if (!row) return null;
    const bikeCount = db
      .prepare('SELECT COUNT(*) AS cnt FROM assets WHERE owner_user_id = ?')
      .get(row.id).cnt;
    return {
      id: row.id,
      handle: row.handle,
      identityNullifier: row.identity_nullifier,
      phoneHash: row.phone_hash,
      givenName: row.given_name,
      verifiedSurname: row.verified_surname,
      surnameHint: row.surname_hint,
      accountRole: row.account_role,
      verificationMethod: row.verification_method,
      passkeyId: row.passkey_id,
      verifiedAt: row.verified_at,
      registeredBikesCount: bikeCount
    };
  }

  function hydrateAsset(row) {
    if (!row) return null;
    const owner = db.prepare('SELECT handle, account_role, verification_method FROM users WHERE id = ?').get(row.owner_user_id);
    const events = db
      .prepare(
        `SELECT id, event_type AS type, previous_key AS previousKey, new_key AS key,
                owner_hint AS ownerHint, note, created_at AS at
         FROM ownership_events
         WHERE asset_id = ?
         ORDER BY id ASC`
      )
      .all(row.id);

    const openChallenge = db
      .prepare(
        `SELECT c.id, c.claimant_user_id AS claimantUserId, u.handle AS claimantHandle,
                c.claimant_surname_hint AS claimantSurnameHint, c.evidence_tier AS evidenceTier,
                c.receipt_ref AS receiptRef, c.photo_ref AS photoRef, c.reason, c.status,
                c.prior_asset_status AS priorAssetStatus, c.created_at AS createdAt
         FROM ownership_challenges c
         JOIN users u ON u.id = c.claimant_user_id
         WHERE c.asset_id = ? AND c.status = 'open'
         ORDER BY c.id DESC
         LIMIT 1`
      )
      .get(row.id);

    const nowMs = Date.now();
    const unlockMs = Date.parse(row.transfer_unlock_at);
    const inProbation = row.verification_tier < 3 && Number.isFinite(unlockMs) && unlockMs > nowMs;
    const probationHoursRemaining = inProbation
      ? Math.max(1, Math.ceil((unlockMs - nowMs) / (1000 * 60 * 60)))
      : 0;

    return {
      id: row.id,
      category: row.category,
      canonicalSerial: row.canonical_serial,
      rawSerial: row.raw_serial,
      ownerUserId: row.owner_user_id,
      ownerHandle: owner ? owner.handle : '',
      ownerVerifiedMethod: owner ? owner.verification_method : '',
      ownerAccountRole: owner ? owner.account_role : 'personal',
      ownershipKey: row.ownership_key,
      ownerSurnameHint: row.owner_surname_hint,
      status: row.status,
      verificationTier: row.verification_tier,
      verificationLabel: tierLabel(row.verification_tier),
      framePhotoRef: row.frame_photo_ref,
      framePhotoData: row.frame_photo_data || '',
      receiptRef: row.receipt_ref,
      transferUnlockAt: row.transfer_unlock_at,
      inProbation,
      probationHoursRemaining,
      make: row.make,
      model: row.model,
      color: row.color,
      year: row.year,
      notes: row.notes,
      crimeRef: row.crime_ref,
      stolenLocation: row.stolen_location,
      registeredAt: row.registered_at,
      updatedAt: row.updated_at,
      openChallenge: openChallenge || null,
      history: events
    };
  }

  function seedIfEmpty(force = false) {
    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
    if (!force && countRow.cnt > 0) return;

    const nowIso = new Date().toISOString();
    const recentProbationUnlock = addDaysIso(nowIso, probationDays);

    withTransaction(() => {
      if (force) {
        db.exec(
          'DELETE FROM ownership_challenges; DELETE FROM ownership_events; DELETE FROM assets; DELETE FROM users;'
        );
      }

      const insertUser = db.prepare(`
        INSERT INTO users (
          handle, identity_nullifier, phone_hash, given_name, verified_surname,
          surname_hint, account_role, verification_method, passkey_id, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const seedUsers = [
        { key: 'patel', handle: 'ILMB-PATEL-01', country: 'GB', idType: 'passport', docId: 'GB771029401', phone: '+447700900101', given: 'Priya', surname: 'Patel', role: 'personal', method: 'eid_kyc', at: '2025-03-10T09:00:00Z' },
        { key: 'morrison', handle: 'ILMB-MORRIS-02', country: 'GB', idType: 'drivers_license', docId: 'UKDL8821044', phone: '+447700900102', given: 'Callum', surname: 'Morrison', role: 'personal', method: 'eid_kyc', at: '2024-06-01T11:30:00Z' },
        { key: 'nakamura', handle: 'ILMB-NAKAMA-03', country: 'US', idType: 'passport', docId: 'US910442817', phone: '+14158901003', given: 'Kenji', surname: 'Nakamura', role: 'personal', method: 'eid_kyc', at: '2025-08-18T14:20:00Z' },
        { key: 'silva', handle: 'ILMB-SILVA-04', country: 'GB', idType: 'passport', docId: 'PT554019882', phone: '+447700900104', given: 'Sofia', surname: 'Silva', role: 'personal', method: 'eid_kyc', at: '2026-04-01T10:00:00Z' },
        { key: 'vance', handle: 'ILMB-VANCE-05', country: 'US', idType: 'drivers_license', docId: 'CA409881223', phone: '+14158901005', given: 'Derek', surname: 'Vance', role: 'personal', method: 'phone_card_mvp', at: nowIso },
        { key: 'alvarez', handle: 'ILMB-ALVARE-06', country: 'US', idType: 'passport', docId: 'US662019441', phone: '+14158901006', given: 'Elena', surname: 'Alvarez', role: 'personal', method: 'eid_kyc', at: '2025-05-02T12:00:00Z' },
        { key: 'dealer', handle: 'ILMB-VALLEY-SHOP', country: 'US', idType: 'business_reg', docId: 'KYB-VALLEY-8812', phone: '+14158909900', given: 'Valley Cycles', surname: 'ValleyCycles', role: 'dealer', method: 'dealer_kyb', at: '2024-01-15T08:00:00Z' }
      ];

      const userIds = {};
      for (const u of seedUsers) {
        const res = insertUser.run(
          u.handle,
          computeIdentityNullifier(u.country, u.idType, u.docId),
          computePhoneHash(u.phone),
          u.given,
          u.surname,
          maskSurname(u.surname),
          u.role,
          u.method,
          `pk_${hmacHex(u.handle).slice(0, 14)}`,
          u.at
        );
        userIds[u.key] = Number(res.lastInsertRowid);
      }

      const insertAsset = db.prepare(`
        INSERT INTO assets (
          category, canonical_serial, raw_serial, owner_user_id, ownership_key,
          owner_surname_hint, status, verification_tier, frame_photo_ref, receipt_ref,
          transfer_unlock_at, make, model, color, year, notes, crime_ref,
          stolen_location, registered_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertEvent = db.prepare(`
        INSERT INTO ownership_events (asset_id, event_type, previous_key, new_key, owner_hint, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const seeds = [
        {
          serial: 'WTU324C0198M',
          rawSerial: 'WTU324C0198M',
          userKey: 'patel',
          surname: 'Patel',
          status: 'owned',
          tier: 3,
          framePhotoRef: 'bottom-bracket-WTU324C0198M.jpg',
          receiptRef: 'INV-TREK-2025-4410',
          transferUnlockAt: '2025-03-14T10:20:00Z',
          make: 'Trek',
          model: 'Domane SL 5',
          color: 'Deep Dark Blue',
          year: 2024,
          notes: 'Carbon bottle cages, Continental GP5000 tires',
          crimeRef: '',
          stolenLocation: '',
          registeredAt: '2025-03-14T10:20:00Z',
          updatedAt: '2025-03-14T10:20:00Z',
          events: [
            { type: 'registered', surname: 'Patel', note: 'Purchase-verified registration by eID-verified owner (INV-TREK-2025-4410)', at: '2025-03-14T10:20:00Z' }
          ]
        },
        {
          serial: 'SBC98214K77',
          rawSerial: 'SBC-98214-K77',
          userKey: 'morrison',
          surname: 'Morrison',
          status: 'stolen',
          tier: 2,
          framePhotoRef: 'frame-stamp-SBC98214K77.jpg',
          receiptRef: '',
          transferUnlockAt: '2024-06-15T14:00:00Z',
          make: 'Specialized',
          model: 'Sirrus X 4.0',
          color: 'Satin Cast Battleship',
          year: 2023,
          notes: 'Rear pannier rack, small ding on left brake lever',
          crimeRef: 'CR-2026-88412',
          stolenLocation: 'Central Station Bike Lockup',
          registeredAt: '2024-06-08T14:00:00Z',
          updatedAt: '2026-11-19T08:45:00Z',
          events: [
            { type: 'registered', surname: 'Morrison', note: 'Tier 2 frame-photo verified registration', at: '2024-06-08T14:00:00Z' },
            { type: 'reported_stolen', surname: 'Morrison', note: 'Reported stolen at Central Station Bike Lockup (Ref: CR-2026-88412)', at: '2026-11-19T08:45:00Z' }
          ]
        },
        {
          serial: 'CA8841029B',
          rawSerial: 'CA8841029B',
          userKey: 'nakamura',
          surname: 'Nakamura',
          status: 'owned',
          tier: 2,
          framePhotoRef: 'canyon-bb-CA8841029B.jpg',
          receiptRef: '',
          transferUnlockAt: '2025-08-29T17:10:00Z',
          make: 'Canyon',
          model: 'Grail CF SL 7',
          color: 'Sandstone',
          year: 2025,
          notes: 'Double-decker hover bar, tan-wall Schwalbe G-One tires',
          crimeRef: '',
          stolenLocation: '',
          registeredAt: '2025-08-22T17:10:00Z',
          updatedAt: '2025-08-22T17:10:00Z',
          events: [
            { type: 'registered', surname: 'Nakamura', note: 'Tier 2 frame-photo registration (probation cleared)', at: '2025-08-22T17:10:00Z' }
          ]
        },
        {
          serial: 'BRM440912X',
          rawSerial: 'BRM-440912-X',
          userKey: 'silva',
          surname: 'Silva',
          status: 'owned',
          tier: 3,
          framePhotoRef: 'brompton-plate-BRM440912X.jpg',
          receiptRef: 'POS-BROMPTON-9921',
          transferUnlockAt: '2026-04-03T16:30:00Z',
          make: 'Brompton',
          model: 'C Line Explore (6-speed)',
          color: 'Racing Green',
          year: 2022,
          notes: 'Front carrier block, Brooks B17 honey saddle',
          crimeRef: '',
          stolenLocation: '',
          registeredAt: '2023-02-11T09:15:00Z',
          updatedAt: '2026-04-03T16:30:00Z',
          events: [
            { type: 'registered', surname: 'OConnor', note: 'Purchase-verified original registration', at: '2023-02-11T09:15:00Z' },
            { type: 'transferred', prevSurname: 'OConnor', surname: 'Silva', note: 'Verified user-to-user sale transfer', at: '2026-04-03T16:30:00Z' }
          ]
        },
        {
          serial: 'SQT774201A',
          rawSerial: 'SQT-774201-A',
          userKey: 'vance',
          surname: 'Vance',
          status: 'owned',
          tier: 1,
          framePhotoRef: '',
          receiptRef: '',
          transferUnlockAt: recentProbationUnlock,
          make: 'Santa Cruz',
          model: 'Hightower C S',
          color: 'Matte Evergreen',
          year: 2025,
          notes: 'Self-declared entry (demo record in 7-day transfer probation)',
          crimeRef: '',
          stolenLocation: '',
          registeredAt: nowIso,
          updatedAt: nowIso,
          events: [
            { type: 'registered', surname: 'Vance', note: 'Tier 1 self-declared registration — 7-day transfer probation active', at: nowIso }
          ]
        }
      ];

      for (const s of seeds) {
        const key = computeOwnershipKey(s.serial, s.surname);
        const res = insertAsset.run(
          'bicycle',
          s.serial,
          s.rawSerial,
          userIds[s.userKey],
          key,
          maskSurname(s.surname),
          s.status,
          s.tier,
          s.framePhotoRef,
          s.receiptRef,
          s.transferUnlockAt,
          s.make,
          s.model,
          s.color,
          s.year,
          s.notes,
          s.crimeRef,
          s.stolenLocation,
          s.registeredAt,
          s.updatedAt
        );
        const assetId = Number(res.lastInsertRowid);
        for (const ev of s.events) {
          const evKey = computeOwnershipKey(s.serial, ev.surname);
          const prevKey = ev.prevSurname ? computeOwnershipKey(s.serial, ev.prevSurname) : null;
          insertEvent.run(assetId, ev.type, prevKey, evKey, maskSurname(ev.surname), ev.note, ev.at);
        }
      }
    });
  }

  // ---------- User Identity Verification & Uniqueness ----------
  function verifyAndCreateUser(payload) {
    const givenName = String(payload.givenName || '').trim();
    const verifiedSurname = String(payload.verifiedSurname || '').trim();
    const country = String(payload.country || 'US').trim().toUpperCase();
    const idType = String(payload.idType || 'passport').trim().toLowerCase();
    const docId = String(payload.docId || '').trim();
    const phone = String(payload.phone || '').trim();
    const accountRole = payload.accountRole === 'dealer' ? 'dealer' : 'personal';
    const verificationMethod =
      accountRole === 'dealer'
        ? 'dealer_kyb'
        : payload.verificationMethod === 'phone_card_mvp'
        ? 'phone_card_mvp'
        : 'eid_kyc';

    if (!givenName || !normalizeSurname(verifiedSurname)) {
      throw new RegistryError(400, 'MISSING_NAME', 'Verified given name and legal surname are required.');
    }

    const identityNullifier = computeIdentityNullifier(country, idType, docId);
    if (!identityNullifier) {
      throw new RegistryError(
        400,
        'INVALID_DOCUMENT_ID',
        'A valid government ID or business registration reference (at least 5 alphanumeric characters) is required.'
      );
    }

    if (isBlockedVoipPhone(phone)) {
      throw new RegistryError(
        400,
        'VOIP_PHONE_BLOCKED',
        'Disposable or VoIP phone numbers are rejected. Please use a carrier-verified mobile number.'
      );
    }

    const phoneHash = computePhoneHash(phone);
    if (!phoneHash) {
      throw new RegistryError(400, 'INVALID_PHONE', 'Enter a valid mobile phone number (at least 8 digits).');
    }

    return withTransaction(() => {
      const dupId = db
        .prepare('SELECT id, handle FROM users WHERE identity_nullifier = ?')
        .get(identityNullifier);
      if (dupId) {
        throw new RegistryError(
          409,
          'DUPLICATE_IDENTITY',
          `This government ID / identity is already verified under an existing unique account (${dupId.handle}). Only one account per person is allowed.`
        );
      }

      const dupPhone = db.prepare('SELECT id, handle FROM users WHERE phone_hash = ?').get(phoneHash);
      if (dupPhone) {
        throw new RegistryError(
          409,
          'DUPLICATE_PHONE',
          'This mobile number is already bound to another verified account.'
        );
      }

      const nowIso = new Date().toISOString();
      let handle = generateHandle(verifiedSurname);
      while (db.prepare('SELECT id FROM users WHERE handle = ?').get(handle)) {
        handle = generateHandle(verifiedSurname);
      }
      const passkeyId = `pk_${crypto.randomBytes(8).toString('hex')}`;

      const res = db
        .prepare(
          `INSERT INTO users (
            handle, identity_nullifier, phone_hash, given_name, verified_surname,
            surname_hint, account_role, verification_method, passkey_id, verified_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          handle,
          identityNullifier,
          phoneHash,
          givenName,
          verifiedSurname,
          maskSurname(verifiedSurname),
          accountRole,
          verificationMethod,
          passkeyId,
          nowIso
        );

      const created = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(res.lastInsertRowid));
      return hydrateUser(created);
    });
  }

  function getUserById(userId) {
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
    if (!row) {
      throw new RegistryError(401, 'USER_NOT_VERIFIED', 'A verified unique user account is required for this action.');
    }
    return hydrateUser(row);
  }

  function lookupUserByHandle(rawHandle) {
    const handle = normalizeHandle(rawHandle);
    if (!handle) {
      throw new RegistryError(400, 'INVALID_HANDLE', 'Enter a valid verified user handle (e.g. ILMB-ALVARE-06).');
    }
    const row = db.prepare('SELECT * FROM users WHERE handle = ?').get(handle);
    if (!row) {
      throw new RegistryError(404, 'BUYER_NOT_FOUND', `No verified user found with handle ${handle}. Buyers must verify once before receiving a bike.`);
    }
    return {
      id: row.id,
      handle: row.handle,
      surnameHint: row.surname_hint,
      accountRole: row.account_role,
      verificationMethod: row.verification_method,
      verifiedAt: row.verified_at
    };
  }

  function listUsers() {
    return db.prepare('SELECT * FROM users ORDER BY id ASC').all().map(hydrateUser);
  }

  // ---------- Asset Operations (Bound to Verified Unique Users) ----------
  function lookupBike(rawSerial) {
    const canonical = normalizeSerial(rawSerial);
    if (!canonical) {
      throw new RegistryError(400, 'INVALID_SERIAL', 'Please enter a frame serial number.');
    }
    const row = db.prepare('SELECT * FROM assets WHERE canonical_serial = ?').get(canonical);
    return {
      canonicalSerial: canonical,
      found: Boolean(row),
      asset: hydrateAsset(row)
    };
  }

  function registerBike(payload) {
    const user = getUserById(payload.userId);
    const rawSerial = String(payload.serial || '').trim();
    const make = String(payload.make || '').trim();
    const model = String(payload.model || '').trim();
    const color = String(payload.color || '').trim();
    const year = payload.year ? Number.parseInt(payload.year, 10) : null;
    const notes = String(payload.notes || '').trim();
    const framePhotoRef = String(payload.framePhotoRef || '').trim();
    const rawPhotoData = String(payload.framePhotoData || '').trim();
    const framePhotoData =
      rawPhotoData.startsWith('data:image/') && rawPhotoData.length <= 350000 ? rawPhotoData : '';
    const receiptRef = String(payload.receiptRef || '').trim();

    const canonical = normalizeSerial(rawSerial);
    if (canonical.length < 4) {
      throw new RegistryError(400, 'INVALID_SERIAL', 'Serial number must have at least 4 alphanumeric characters.');
    }
    if (!make || !model) {
      throw new RegistryError(400, 'MISSING_DETAILS', 'Bicycle make and model are required.');
    }

    // Verification tier: dealers automatically mint Tier 3 POS records
    let verificationTier = 1;
    if (user.accountRole === 'dealer' || receiptRef) {
      verificationTier = 3;
    } else if (framePhotoRef || framePhotoData) {
      verificationTier = 2;
    }

    return withTransaction(() => {
      // 1. Strict single-registration check
      const existing = db.prepare('SELECT * FROM assets WHERE canonical_serial = ?').get(canonical);
      if (existing) {
        throw new RegistryError(
          409,
          'DUPLICATE_SERIAL',
          `Serial ${canonical} is already registered in the shared database. Only the verified owner can transfer it, or you can open an ownership dispute.`,
          { existing: hydrateAsset(existing) }
        );
      }

      // 2. Personal account quota (bound to unique human user ID!)
      if (user.accountRole !== 'dealer') {
        const countRow = db
          .prepare('SELECT COUNT(*) AS cnt FROM assets WHERE owner_user_id = ?')
          .get(user.id);
        if (countRow.cnt >= maxPersonalQuota) {
          throw new RegistryError(
            429,
            'QUOTA_EXCEEDED',
            `Personal verified account limit reached (${maxPersonalQuota} registered bikes). Verified bike shops use a KYB dealer account.`
          );
        }
      }

      // 3. Sequential serial squatting detection
      if (user.accountRole !== 'dealer') {
        const candidateSeq = splitSerialSequence(canonical);
        if (candidateSeq) {
          const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          const recentMine = db
            .prepare(
              `SELECT canonical_serial FROM assets
               WHERE owner_user_id = ? AND registered_at >= ?`
            )
            .all(user.id, cutoffIso);

          for (const row of recentMine) {
            const otherSeq = splitSerialSequence(row.canonical_serial);
            if (
              otherSeq &&
              otherSeq.prefix === candidateSeq.prefix &&
              otherSeq.suffix === candidateSeq.suffix &&
              Math.abs(otherSeq.number - candidateSeq.number) <= 2
            ) {
              throw new RegistryError(
                429,
                'SEQUENTIAL_SQUATTING_DETECTED',
                `Sequential serial pattern blocked (${row.canonical_serial} -> ${canonical}). Bulk sequential registration requires a KYB dealer account.`
              );
            }
          }
        }
      }

      const nowIso = new Date().toISOString();
      // Always bind the ownership key to the user's ID-verified surname!
      const ownershipKey = computeOwnershipKey(canonical, user.verifiedSurname);
      const transferUnlockAt =
        verificationTier === 3 ? nowIso : addDaysIso(nowIso, probationDays);

      const finalReceipt = receiptRef || (user.accountRole === 'dealer' ? `DEALER-POS-${user.handle}` : '');

      const res = db
        .prepare(
          `INSERT INTO assets (
            category, canonical_serial, raw_serial, owner_user_id, ownership_key,
            owner_surname_hint, status, verification_tier, frame_photo_ref, frame_photo_data,
            receipt_ref, transfer_unlock_at, make, model, color, year, notes, crime_ref,
            stolen_location, registered_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'owned', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?)`
        )
        .run(
          'bicycle',
          canonical,
          rawSerial,
          user.id,
          ownershipKey,
          user.surnameHint,
          verificationTier,
          framePhotoRef,
          framePhotoData,
          finalReceipt,
          transferUnlockAt,
          make,
          model,
          color,
          Number.isFinite(year) ? year : null,
          notes,
          nowIso,
          nowIso
        );

      const assetId = Number(res.lastInsertRowid);
      const tierNote =
        user.accountRole === 'dealer'
          ? `Dealer KYB genesis registration (${user.handle}) — Tier 3 instant transfer ready`
          : verificationTier === 3
          ? `Tier 3 purchase-verified registration by ${user.handle} (Receipt: ${finalReceipt})`
          : verificationTier === 2
          ? `Tier 2 frame-photo registration by ${user.handle} (${framePhotoRef}) — ${probationDays}-day probation active`
          : `Tier 1 self-declared registration by ${user.handle} — ${probationDays}-day probation active`;

      db.prepare(
        `INSERT INTO ownership_events (asset_id, event_type, previous_key, new_key, owner_hint, note, created_at)
         VALUES (?, 'registered', NULL, ?, ?, ?, ?)`
      ).run(assetId, ownershipKey, user.surnameHint, tierNote, nowIso);

      const created = db.prepare('SELECT * FROM assets WHERE id = ?').get(assetId);
      return hydrateAsset(created);
    });
  }

  function verifyOwnerAccess(rawSerial, userId) {
    const user = getUserById(userId);
    const canonical = normalizeSerial(rawSerial);
    const row = db.prepare('SELECT * FROM assets WHERE canonical_serial = ?').get(canonical);
    if (!row) {
      throw new RegistryError(404, 'NOT_FOUND', `No bicycle registered under serial ${canonical || '(empty)'}.`);
    }
    const expectedKey = computeOwnershipKey(canonical, user.verifiedSurname);
    if (row.owner_user_id !== user.id || row.ownership_key !== expectedKey) {
      throw new RegistryError(
        403,
        'NOT_ACTIVE_OWNER',
        `Signed-in user ${user.handle} is not the verified owner of ${canonical}.`
      );
    }
    return { user, asset: hydrateAsset(row) };
  }

  function transferOwnership(rawSerial, sellerUserId, buyerHandleRaw, note = '') {
    const buyerHandle = normalizeHandle(buyerHandleRaw);
    if (!buyerHandle) {
      throw new RegistryError(400, 'INVALID_BUYER', "Enter the buyer's verified handle (e.g. ILMB-ALVARE-06).");
    }

    return withTransaction(() => {
      const { user: seller, asset } = verifyOwnerAccess(rawSerial, sellerUserId);

      if (asset.status === 'disputed') {
        throw new RegistryError(423, 'ASSET_DISPUTED', 'Transfers are frozen while an ownership dispute is active.');
      }

      if (asset.inProbation) {
        throw new RegistryError(
          423,
          'PROBATION_LOCKED',
          `Transfer locked during anti-squatting probation (~${asset.probationHoursRemaining}h remaining). Wait for probation to clear or upgrade to Tier 3 Purchase-Verified.`,
          { transferUnlockAt: asset.transferUnlockAt, probationHoursRemaining: asset.probationHoursRemaining }
        );
      }

      const buyerRow = db.prepare('SELECT * FROM users WHERE handle = ?').get(buyerHandle);
      if (!buyerRow) {
        throw new RegistryError(
          404,
          'BUYER_NOT_VERIFIED',
          `No verified user account found for handle ${buyerHandle}. Both seller and buyer must be unique verified users.`
        );
      }

      if (buyerRow.id === seller.id) {
        throw new RegistryError(400, 'SELF_TRANSFER', 'You cannot transfer a bicycle to your own account.');
      }

      const nextKey = computeOwnershipKey(asset.canonicalSerial, buyerRow.verified_surname);
      const nowIso = new Date().toISOString();

      db.prepare(
        `UPDATE assets
         SET owner_user_id = ?, ownership_key = ?, owner_surname_hint = ?, status = 'owned',
             crime_ref = '', stolen_location = '', updated_at = ?
         WHERE id = ?`
      ).run(buyerRow.id, nextKey, buyerRow.surname_hint, nowIso, asset.id);

      const cleanNote =
        String(note || '').trim() ||
        `Verified handoff from ${seller.handle} to ${buyerRow.handle}`;

      db.prepare(
        `INSERT INTO ownership_events (asset_id, event_type, previous_key, new_key, owner_hint, note, created_at)
         VALUES (?, 'transferred', ?, ?, ?, ?, ?)`
      ).run(asset.id, asset.ownershipKey, nextKey, buyerRow.surname_hint, cleanNote, nowIso);

      const updated = db.prepare('SELECT * FROM assets WHERE id = ?').get(asset.id);
      return hydrateAsset(updated);
    });
  }

  function toggleStolen(rawSerial, userId, { crimeRef = '', stolenLocation = '' } = {}) {
    return withTransaction(() => {
      const { asset } = verifyOwnerAccess(rawSerial, userId);
      if (asset.status === 'disputed') {
        throw new RegistryError(423, 'ASSET_DISPUTED', 'Cannot modify theft status while a dispute is active.');
      }

      const nowIso = new Date().toISOString();
      if (asset.status === 'stolen') {
        db.prepare(
          `UPDATE assets SET status = 'owned', crime_ref = '', stolen_location = '', updated_at = ? WHERE id = ?`
        ).run(nowIso, asset.id);

        db.prepare(
          `INSERT INTO ownership_events (asset_id, event_type, previous_key, new_key, owner_hint, note, created_at)
           VALUES (?, 'recovered', ?, ?, ?, ?, ?)`
        ).run(asset.id, asset.ownershipKey, asset.ownershipKey, asset.ownerSurnameHint, 'Marked recovered by verified owner', nowIso);
      } else {
        const ref = String(crimeRef || '').trim();
        const loc = String(stolenLocation || '').trim();
        db.prepare(
          `UPDATE assets SET status = 'stolen', crime_ref = ?, stolen_location = ?, updated_at = ? WHERE id = ?`
        ).run(ref, loc, nowIso, asset.id);

        const note = `Reported stolen${loc ? ' at ' + loc : ''}${ref ? ' (Ref: ' + ref + ')' : ''}`;
        db.prepare(
          `INSERT INTO ownership_events (asset_id, event_type, previous_key, new_key, owner_hint, note, created_at)
           VALUES (?, 'reported_stolen', ?, ?, ?, ?, ?)`
        ).run(asset.id, asset.ownershipKey, asset.ownershipKey, asset.ownerSurnameHint, note, nowIso);
      }

      const updated = db.prepare('SELECT * FROM assets WHERE id = ?').get(asset.id);
      return hydrateAsset(updated);
    });
  }

  function upgradeVerification(rawSerial, userId, { framePhotoRef = '', receiptRef = '' } = {}) {
    return withTransaction(() => {
      const { asset } = verifyOwnerAccess(rawSerial, userId);
      const nextPhoto = String(framePhotoRef || '').trim() || asset.framePhotoRef;
      const nextReceipt = String(receiptRef || '').trim() || asset.receiptRef;

      let nextTier = asset.verificationTier;
      if (nextReceipt) nextTier = 3;
      else if (nextPhoto && nextTier < 2) nextTier = 2;

      if (nextTier <= asset.verificationTier) {
        throw new RegistryError(400, 'NO_UPGRADE', 'Provide a frame photo (Tier 2) or purchase receipt reference (Tier 3) to upgrade.');
      }

      const nowIso = new Date().toISOString();
      const nextUnlock = nextTier === 3 ? nowIso : asset.transferUnlockAt;

      db.prepare(
        `UPDATE assets
         SET verification_tier = ?, frame_photo_ref = ?, receipt_ref = ?,
             transfer_unlock_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(nextTier, nextPhoto, nextReceipt, nextUnlock, nowIso, asset.id);

      const note =
        nextTier === 3
          ? `Upgraded to Tier 3 Purchase-Verified (Receipt: ${nextReceipt}) — transfer lock cleared`
          : `Upgraded to Tier 2 Frame Photo Verified (${nextPhoto})`;

      db.prepare(
        `INSERT INTO ownership_events (asset_id, event_type, previous_key, new_key, owner_hint, note, created_at)
         VALUES (?, 'tier_upgraded', ?, ?, ?, ?, ?)`
      ).run(asset.id, asset.ownershipKey, asset.ownershipKey, asset.ownerSurnameHint, note, nowIso);

      const updated = db.prepare('SELECT * FROM assets WHERE id = ?').get(asset.id);
      return hydrateAsset(updated);
    });
  }

  function fastForwardProbation(rawSerial, userId) {
    return withTransaction(() => {
      const { asset } = verifyOwnerAccess(rawSerial, userId);
      const pastIso = new Date(Date.now() - 60 * 1000).toISOString();
      db.prepare('UPDATE assets SET transfer_unlock_at = ?, updated_at = ? WHERE id = ?').run(
        pastIso,
        new Date().toISOString(),
        asset.id
      );
      const updated = db.prepare('SELECT * FROM assets WHERE id = ?').get(asset.id);
      return hydrateAsset(updated);
    });
  }

  function openDispute(rawSerial, { claimantUserId, receiptRef = '', photoRef = '', reason = '' }) {
    const claimant = getUserById(claimantUserId);
    const canonical = normalizeSerial(rawSerial);
    const cleanReceipt = String(receiptRef || '').trim();
    const cleanPhoto = String(photoRef || '').trim();
    const cleanReason = String(reason || '').trim();

    if (!cleanReason) {
      throw new RegistryError(400, 'MISSING_REASON', 'Describe your ownership claim and evidence.');
    }

    const evidenceTier = cleanReceipt ? 3 : cleanPhoto ? 2 : 1;

    return withTransaction(() => {
      const row = db.prepare('SELECT * FROM assets WHERE canonical_serial = ?').get(canonical);
      if (!row) {
        throw new RegistryError(404, 'NOT_FOUND', `No existing record found for serial ${canonical}.`);
      }

      if (row.owner_user_id === claimant.id) {
        throw new RegistryError(400, 'ALREADY_OWNER', 'You are already the verified active owner of this bicycle.');
      }

      const existingOpen = db
        .prepare("SELECT id FROM ownership_challenges WHERE asset_id = ? AND status = 'open'")
        .get(row.id);
      if (existingOpen) {
        throw new RegistryError(409, 'DISPUTE_ALREADY_OPEN', 'An ownership dispute is already open for this bicycle.');
      }

      const claimantKey = computeOwnershipKey(canonical, claimant.verifiedSurname);
      const nowIso = new Date().toISOString();

      const res = db
        .prepare(
          `INSERT INTO ownership_challenges (
            asset_id, claimant_user_id, claimant_surname_hint, claimant_key, evidence_tier,
            receipt_ref, photo_ref, reason, prior_asset_status, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
        )
        .run(
          row.id,
          claimant.id,
          claimant.surnameHint,
          claimantKey,
          evidenceTier,
          cleanReceipt,
          cleanPhoto,
          cleanReason,
          row.status,
          nowIso
        );

      db.prepare("UPDATE assets SET status = 'disputed', updated_at = ? WHERE id = ?").run(nowIso, row.id);

      db.prepare(
        `INSERT INTO ownership_events (asset_id, event_type, previous_key, new_key, owner_hint, note, created_at)
         VALUES (?, 'dispute_opened', ?, ?, ?, ?, ?)`
      ).run(
        row.id,
        row.ownership_key,
        row.ownership_key,
        claimant.surnameHint,
        `Ownership challenge opened by verified user ${claimant.handle} (${tierLabel(evidenceTier)}) — transfers frozen`,
        nowIso
      );

      const updated = db.prepare('SELECT * FROM assets WHERE id = ?').get(row.id);
      return {
        challengeId: Number(res.lastInsertRowid),
        asset: hydrateAsset(updated)
      };
    });
  }

  function resolveDispute(challengeId, { decision, reviewerNote = '' }) {
    if (decision !== 'approve' && decision !== 'reject') {
      throw new RegistryError(400, 'INVALID_DECISION', 'Decision must be "approve" or "reject".');
    }

    return withTransaction(() => {
      const challenge = db
        .prepare('SELECT * FROM ownership_challenges WHERE id = ?')
        .get(Number(challengeId));
      if (!challenge) {
        throw new RegistryError(404, 'CHALLENGE_NOT_FOUND', 'Dispute record not found.');
      }
      if (challenge.status !== 'open') {
        throw new RegistryError(409, 'CHALLENGE_CLOSED', 'This dispute has already been resolved.');
      }

      const assetRow = db.prepare('SELECT * FROM assets WHERE id = ?').get(challenge.asset_id);
      const claimant = db.prepare('SELECT * FROM users WHERE id = ?').get(challenge.claimant_user_id);
      const nowIso = new Date().toISOString();
      const cleanNote = String(reviewerNote || '').trim();

      if (decision === 'approve') {
        db.prepare(
          `UPDATE ownership_challenges
           SET status = 'approved', resolution_note = ?, resolved_at = ?
           WHERE id = ?`
        ).run(cleanNote || 'Approved based on superior proof of ownership', nowIso, challenge.id);

        const nextTier = Math.max(assetRow.verification_tier, challenge.evidence_tier);
        const nextUnlock = nextTier === 3 ? nowIso : addDaysIso(nowIso, probationDays);

        db.prepare(
          `UPDATE assets
           SET owner_user_id = ?, ownership_key = ?, owner_surname_hint = ?, status = 'owned',
               verification_tier = ?,
               frame_photo_ref = CASE WHEN ? != '' THEN ? ELSE frame_photo_ref END,
               receipt_ref = CASE WHEN ? != '' THEN ? ELSE receipt_ref END,
               transfer_unlock_at = ?, crime_ref = '', stolen_location = '', updated_at = ?
           WHERE id = ?`
        ).run(
          claimant.id,
          challenge.claimant_key,
          claimant.surname_hint,
          nextTier,
          challenge.photo_ref,
          challenge.photo_ref,
          challenge.receipt_ref,
          challenge.receipt_ref,
          nextUnlock,
          nowIso,
          assetRow.id
        );

        db.prepare(
          `INSERT INTO ownership_events (asset_id, event_type, previous_key, new_key, owner_hint, note, created_at)
           VALUES (?, 'dispute_reassigned', ?, ?, ?, ?, ?)`
        ).run(
          assetRow.id,
          assetRow.ownership_key,
          challenge.claimant_key,
          claimant.surname_hint,
          cleanNote || `Squatted key revoked and atomically re-keyed to verified user ${claimant.handle}`,
          nowIso
        );
      } else {
        db.prepare(
          `UPDATE ownership_challenges
           SET status = 'rejected', resolution_note = ?, resolved_at = ?
           WHERE id = ?`
        ).run(cleanNote || 'Insufficient proof provided', nowIso, challenge.id);

        const restoreStatus = challenge.prior_asset_status === 'stolen' ? 'stolen' : 'owned';
        db.prepare('UPDATE assets SET status = ?, updated_at = ? WHERE id = ?').run(
          restoreStatus,
          nowIso,
          assetRow.id
        );

        db.prepare(
          `INSERT INTO ownership_events (asset_id, event_type, previous_key, new_key, owner_hint, note, created_at)
           VALUES (?, 'dispute_rejected', ?, ?, ?, ?, ?)`
        ).run(
          assetRow.id,
          assetRow.ownership_key,
          assetRow.ownership_key,
          assetRow.owner_surname_hint,
          cleanNote || 'Ownership challenge rejected — original verified owner retained',
          nowIso
        );
      }

      const updated = db.prepare('SELECT * FROM assets WHERE id = ?').get(assetRow.id);
      return hydrateAsset(updated);
    });
  }

  function listRegistry() {
    const users = listUsers();
    const assets = db.prepare('SELECT * FROM assets ORDER BY id DESC').all().map(hydrateAsset);
    const challenges = db
      .prepare(
        `SELECT c.id, c.asset_id AS assetId, a.canonical_serial AS canonicalSerial,
                a.make, a.model, a.verification_tier AS currentOwnerTier,
                a.owner_surname_hint AS currentOwnerHint,
                ou.handle AS currentOwnerHandle,
                cu.handle AS claimantHandle,
                c.claimant_surname_hint AS claimantSurnameHint,
                c.evidence_tier AS evidenceTier, c.receipt_ref AS receiptRef,
                c.photo_ref AS photoRef, c.reason, c.status,
                c.resolution_note AS resolutionNote, c.created_at AS createdAt,
                c.resolved_at AS resolvedAt
         FROM ownership_challenges c
         JOIN assets a ON a.id = c.asset_id
         JOIN users ou ON ou.id = a.owner_user_id
         JOIN users cu ON cu.id = c.claimant_user_id
         ORDER BY CASE WHEN c.status = 'open' THEN 0 ELSE 1 END, c.id DESC`
      )
      .all();

    return {
      stats: {
        users: users.length,
        total: assets.length,
        owned: assets.filter((a) => a.status === 'owned').length,
        stolen: assets.filter((a) => a.status === 'stolen').length,
        disputed: assets.filter((a) => a.status === 'disputed').length,
        inProbation: assets.filter((a) => a.inProbation).length,
        openChallenges: challenges.filter((c) => c.status === 'open').length
      },
      users,
      assets,
      challenges
    };
  }

  function close() {
    db.close();
  }

  seedIfEmpty(false);

  return {
    db,
    verifyAndCreateUser,
    getUserById,
    lookupUserByHandle,
    listUsers,
    lookupBike,
    registerBike,
    verifyOwnerAccess,
    transferOwnership,
    toggleStolen,
    upgradeVerification,
    fastForwardProbation,
    openDispute,
    resolveDispute,
    listRegistry,
    resetDemoData: () => seedIfEmpty(true),
    close
  };
}

module.exports = {
  createRegistry,
  RegistryError,
  normalizeSerial,
  normalizeSurname,
  maskSurname,
  computeOwnershipKey,
  computeIdentityNullifier,
  computePhoneHash,
  PROBATION_DAYS,
  MAX_PERSONAL_QUOTA
};
