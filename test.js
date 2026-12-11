'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRegistry, RegistryError, computeOwnershipKey } = require('./db');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ilmb-sqlite-v2-test-'));
const dbFile = path.join(tmpDir, 'test.db');

const reg = createRegistry(dbFile, { probationDays: 7, maxPersonalQuota: 3 });

try {
  // 1. Create a verified unique user
  const walker = reg.verifyAndCreateUser({
    givenName: 'Sam',
    verifiedSurname: 'Walker',
    country: 'GB',
    idType: 'passport',
    docId: 'GB-99102488',
    phone: '+447700912345',
    verificationMethod: 'eid_kyc'
  });
  assert.ok(walker.identityNullifier.startsWith('NULL-'));
  assert.ok(walker.passkeyId.startsWith('pk_'));
  assert.equal(walker.verifiedSurname, 'Walker');

  // 2. Duplicate government ID blocked (even with a different name & different phone!)
  assert.throws(
    () =>
      reg.verifyAndCreateUser({
        givenName: 'Fake',
        verifiedSurname: 'Alias',
        country: 'GB',
        idType: 'passport',
        docId: 'gb 9910-2488',
        phone: '+447700999999'
      }),
    (err) => err instanceof RegistryError && err.code === 'DUPLICATE_IDENTITY'
  );

  // 3. Duplicate mobile phone blocked
  assert.throws(
    () =>
      reg.verifyAndCreateUser({
        givenName: 'Other',
        verifiedSurname: 'Person',
        country: 'GB',
        idType: 'passport',
        docId: 'GB88881111',
        phone: '+447700912345'
      }),
    (err) => err instanceof RegistryError && err.code === 'DUPLICATE_PHONE'
  );

  // 4. VoIP / burner phone rejected
  assert.throws(
    () =>
      reg.verifyAndCreateUser({
        givenName: 'Bot',
        verifiedSurname: 'Account',
        country: 'US',
        idType: 'passport',
        docId: 'US12345678',
        phone: '+14155550199'
      }),
    (err) => err instanceof RegistryError && err.code === 'VOIP_PHONE_BLOCKED'
  );

  // 5. Register a bike bound to verified user's locked legal surname -> enters 7d probation
  const bike = reg.registerBike({
    userId: walker.id,
    serial: 'NEW-55100-X',
    make: 'Cannondale',
    model: 'Topstone 1'
  });
  assert.equal(bike.ownerUserId, walker.id);
  assert.equal(bike.ownershipKey, computeOwnershipKey('NEW55100X', 'Walker'));
  assert.equal(bike.inProbation, true);

  // 6. Transfer locked during probation
  const buyer = reg.lookupUserByHandle('ILMB-ALVARE-06');
  assert.throws(
    () => reg.transferOwnership('NEW55100X', walker.id, buyer.handle),
    (err) => err instanceof RegistryError && err.code === 'PROBATION_LOCKED'
  );

  // 7. Upgrade to Tier 3 unlocks transfer -> verified seller to verified buyer handoff
  const upgraded = reg.upgradeVerification('NEW55100X', walker.id, { receiptRef: 'REC-CANNON-771' });
  assert.equal(upgraded.inProbation, false);

  const transferred = reg.transferOwnership('NEW55100X', walker.id, buyer.handle, 'Verified sale');
  assert.equal(transferred.ownerUserId, buyer.id);
  assert.equal(transferred.ownershipKey, computeOwnershipKey('NEW55100X', 'Alvarez'));

  // Seller no longer has access
  assert.throws(
    () => reg.verifyOwnerAccess('NEW55100X', walker.id),
    (err) => err instanceof RegistryError && err.code === 'NOT_ACTIVE_OWNER'
  );

  // 8. Sequential serial squatting blocked on personal verified account
  reg.registerBike({ userId: walker.id, serial: 'RANGE1001', make: 'A', model: 'B' });
  assert.throws(
    () => reg.registerBike({ userId: walker.id, serial: 'RANGE1002', make: 'A', model: 'B' }),
    (err) => err instanceof RegistryError && err.code === 'SEQUENTIAL_SQUATTING_DETECTED'
  );

  // 9. Personal quota enforced (3 in this test) while KYB dealer can mint sequential Tier 3 stock
  reg.registerBike({ userId: walker.id, serial: 'QUOTA2010', make: 'A', model: 'B' });
  reg.registerBike({ userId: walker.id, serial: 'QUOTA2090', make: 'A', model: 'B' });
  assert.throws(
    () => reg.registerBike({ userId: walker.id, serial: 'QUOTA2190', make: 'A', model: 'B' }),
    (err) => err instanceof RegistryError && err.code === 'QUOTA_EXCEEDED'
  );

  const dealer = reg.listUsers().find((u) => u.accountRole === 'dealer');
  const pos1 = reg.registerBike({ userId: dealer.id, serial: 'SHOP8001', make: 'Trek', model: 'FX 3' });
  const pos2 = reg.registerBike({ userId: dealer.id, serial: 'SHOP8002', make: 'Trek', model: 'FX 3' });
  assert.equal(pos1.verificationTier, 3);
  assert.equal(pos2.inProbation, false);

  // 10. Verified claimant dispute & atomic re-key keeps exactly 1 SQLite row per serial
  const opened = reg.openDispute('SQT774201A', {
    claimantUserId: buyer.id,
    receiptRef: 'INV-SC-2025-8821',
    reason: 'Purchased new; stolen prior to registration.'
  });
  assert.equal(opened.asset.status, 'disputed');

  const resolved = reg.resolveDispute(opened.challengeId, { decision: 'approve' });
  assert.equal(resolved.status, 'owned');
  assert.equal(resolved.ownerUserId, buyer.id);
  assert.equal(resolved.ownershipKey, computeOwnershipKey('SQT774201A', 'Alvarez'));

  const rowCount = reg.db
    .prepare("SELECT COUNT(*) AS cnt FROM assets WHERE canonical_serial = 'SQT774201A'")
    .get();
  assert.equal(rowCount.cnt, 1);

  console.log('ALL 10 VERIFIED-USER + ANTI-SQUATTING SQLITE TESTS PASSED!');
} finally {
  reg.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
