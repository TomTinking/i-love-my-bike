(function () {
  'use strict';

  // ---------- PWA Service Worker & Install Prompt ----------
  let deferredInstallPrompt = null;
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    const btn = document.getElementById('btn-install-pwa');
    if (btn) btn.classList.remove('hidden');
  });
  const installBtn = document.getElementById('btn-install-pwa');
  if (installBtn) {
    installBtn.addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      installBtn.classList.add('hidden');
    });
  }

  // ---------- Client SHA-256 Preview ----------
  function sha256Fallback(ascii) {
    function rightRotate(v, a) { return (v >>> a) | (v << (32 - a)); }
    const mathPow = Math.pow, maxWord = mathPow(2, 32);
    let result = '';
    const words = [], asciiBitLength = ascii.length * 8;
    let hash = (sha256Fallback.h = sha256Fallback.h || []);
    const k = (sha256Fallback.k = sha256Fallback.k || []);
    let primeCounter = k.length;
    const isComposite = {};
    for (let c = 2; primeCounter < 64; c++) {
      if (!isComposite[c]) {
        for (let i = 0; i < 313; i += c) isComposite[i] = c;
        hash[primeCounter] = (mathPow(c, 0.5) * maxWord) | 0;
        k[primeCounter++] = (mathPow(c, 1 / 3) * maxWord) | 0;
      }
    }
    ascii += '\x80';
    while ((ascii.length % 64) - 56) ascii += '\x00';
    for (let i = 0; i < ascii.length; i++) words[i >> 2] |= ascii.charCodeAt(i) << (((3 - i) % 4) * 8);
    words[words.length] = (asciiBitLength / maxWord) | 0;
    words[words.length] = asciiBitLength;
    for (let j = 0; j < words.length; ) {
      const w = words.slice(j, (j += 16)), oldHash = hash.slice(0);
      hash = hash.slice(0, 8);
      for (let i = 0; i < 64; i++) {
        const w15 = w[i - 15], w2 = w[i - 2], a = hash[0], e = hash[4];
        const t1 = hash[7] + (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) + ((e & hash[5]) ^ (~e & hash[6])) + k[i] +
          (w[i] = i < 16 ? w[i] : (w[i - 16] + (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) + w[i - 7] + (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))) | 0);
        const t2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash = [(t1 + t2) | 0].concat(hash);
        hash[4] = (hash[4] + t1) | 0;
      }
      for (let i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
    }
    for (let i = 0; i < 8; i++) for (let j = 3; j + 1; j--) { const b = (hash[i] >> (j * 8)) & 255; result += (b < 16 ? '0' : '') + b.toString(16); }
    return result;
  }

  async function sha256Hex(message) {
    try {
      if (window.crypto && window.crypto.subtle) {
        const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(message));
        return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (_) {}
    return sha256Fallback(unescape(encodeURIComponent(message)));
  }

  function normalizeSerial(raw) { return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  function normalizeSurname(raw) { return String(raw || '').trim().toLowerCase().replace(/\s+/g, ' '); }
  async function computeOwnershipKey(rawSerial, rawSurname) {
    const serial = normalizeSerial(rawSerial), surname = normalizeSurname(rawSurname);
    if (!serial || !surname) return '';
    const hex = await sha256Hex(`ILMB::${serial}::${surname}`);
    return `ILMB-${hex.slice(0, 8).toUpperCase()}-${hex.slice(8, 16).toUpperCase()}`;
  }

  function escapeHtml(str) {
    return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function formatDate(iso) {
    try { return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); } catch { return iso; }
  }

  // ---------- API ----------
  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || `Request failed (${res.status})`);
      err.code = data.error || 'HTTP_ERROR';
      err.status = res.status;
      err.details = data.details || null;
      throw err;
    }
    return data;
  }

  // ---------- App State ----------
  let activeTab = 'check';
  let registryFilter = 'all';
  let cachedSnapshot = { stats: {}, users: [], assets: [], challenges: [] };
  let activeUserId = null;
  let selectedManageSerial = null;
  let toastTimer = null;

  function getActiveUser() {
    return (cachedSnapshot.users || []).find((u) => u.id === activeUserId) || (cachedSnapshot.users || [])[0] || null;
  }

  function showToast(message, tone = 'success') {
    const el = document.getElementById('toast');
    const cls = tone === 'danger' ? 'status-danger text-danger' : tone === 'warning' ? 'status-warning text-warning' : 'status-success text-success';
    el.className = `toast ${cls}`;
    el.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 5000);
  }

  function tierBadgeHtml(tier, label) {
    const cls = tier === 3 ? 'badge-success' : tier === 2 ? 'badge-warning' : 'badge-danger';
    return `<span class="badge ${cls}">${escapeHtml(label || `Tier ${tier}`)}</span>`;
  }

  function statusBadgeHtml(bike) {
    if (bike.status === 'stolen') return '<span class="badge badge-danger">Reported Stolen</span>';
    if (bike.status === 'disputed') return '<span class="badge badge-danger">Ownership Disputed</span>';
    if (bike.inProbation) return `<span class="badge badge-warning">Owned · Probation (${bike.probationHoursRemaining}h)</span>`;
    return '<span class="badge badge-success">Owned</span>';
  }

  function methodLabel(m) {
    if (m === 'dealer_kyb') return 'Dealer KYB';
    if (m === 'phone_card_mvp') return 'Phone + Card';
    return 'eID KYC';
  }

  function renderSessionBar() {
    const users = cachedSnapshot.users || [];
    const sel = document.getElementById('user-switcher');
    if (!users.some((u) => u.id === activeUserId)) {
      const nakamura = users.find((u) => u.handle === 'ILMB-NAKAMA-03');
      activeUserId = nakamura ? nakamura.id : users[0] ? users[0].id : null;
    }

    sel.innerHTML = users
      .map(
        (u) =>
          `<option value="${u.id}" ${u.id === activeUserId ? 'selected' : ''}>${escapeHtml(u.givenName)} ${escapeHtml(u.verifiedSurname)} (${escapeHtml(u.handle)}${u.accountRole === 'dealer' ? ' · Dealer' : ''})</option>`
      )
      .join('');

    const me = getActiveUser();
    const summary = document.getElementById('session-summary');
    if (!me) {
      summary.innerHTML = '<span class="badge badge-danger">No Verified User</span>';
      return;
    }

    summary.innerHTML = `
      <span class="badge ${me.accountRole === 'dealer' ? 'badge-warning' : 'badge-success'}">${escapeHtml(methodLabel(me.verificationMethod))} Verified</span>
      <strong>${escapeHtml(me.givenName)} ${escapeHtml(me.verifiedSurname)}</strong>
      <span class="mono text-muted" style="font-size:0.76rem;">${escapeHtml(me.handle)}</span>
      <span class="text-muted" style="font-size:0.75rem;">&middot; Nullifier <span class="mono">${escapeHtml(me.identityNullifier)}</span> &middot; Bikes: <strong>${me.registeredBikesCount}${me.accountRole === 'personal' ? '/5' : ' (Dealer)'}</strong></span>
    `;

    // Sync locked surname fields
    document.getElementById('reg-surname').value = me.verifiedSurname;
    document.getElementById('reg-owner-meta').textContent =
      me.accountRole === 'dealer'
        ? `Dealer KYB account (${me.handle}) — auto-mints Tier 3 instant-transfer inventory.`
        : `Locked to verified account ${me.handle} (${me.registeredBikesCount}/5 personal quota used).`;
    document.getElementById('disp-claimant-display').value = `${me.givenName} ${me.verifiedSurname} (${me.handle})`;

    updateRegistrationPreview();
    if (activeTab === 'manage') renderMyBikesPicker();
  }

  async function refreshSnapshot() {
    cachedSnapshot = await api('/api/registry');
    const s = cachedSnapshot.stats;
    document.getElementById('header-stats').innerHTML =
      `<strong>${s.users}</strong> Verified Users &middot; <strong>${s.total}</strong> Bikes` +
      (s.stolen > 0 ? ` &middot; <span class="text-danger" style="font-weight:600;">${s.stolen} Stolen</span>` : '') +
      (s.disputed > 0 ? ` &middot; <span class="text-warning" style="font-weight:600;">${s.disputed} Disputed</span>` : '');
    document.getElementById('pwa-status').textContent = `SQLite connected · ${s.users} unique verified users · ${s.openChallenges} open dispute(s)`;

    renderSessionBar();
    if (activeTab === 'registry') renderRegistryList();
    if (activeTab === 'disputes') renderDisputesQueue();
    if (activeTab === 'identity') renderUsersList();
    if (activeTab === 'manage') renderMyBikesPicker();
  }

  function switchTab(tabName) {
    activeTab = tabName;
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    ['check', 'register', 'manage', 'disputes', 'identity', 'registry'].forEach((name) => {
      document.getElementById(`panel-${name}`).classList.toggle('hidden', name !== tabName);
    });
    if (tabName === 'registry') renderRegistryList();
    if (tabName === 'disputes') renderDisputesQueue();
    if (tabName === 'identity') renderUsersList();
    if (tabName === 'manage') renderMyBikesPicker();
  }

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('user-switcher').addEventListener('change', (e) => {
    activeUserId = Number(e.target.value);
    selectedManageSerial = null;
    document.getElementById('manage-workspace').classList.add('hidden');
    renderSessionBar();
    const me = getActiveUser();
    if (me) showToast(`Passkey switched to ${me.givenName} ${me.verifiedSurname} (${me.handle}).`, 'success');
  });

  document.getElementById('btn-goto-verify').addEventListener('click', () => switchTab('identity'));

  function renderTimeline(history) {
    const labels = {
      registered: { text: 'Registered', cls: 'text-brand' },
      transferred: { text: 'Verified Transfer', cls: 'text-success' },
      reported_stolen: { text: 'Reported Stolen', cls: 'text-danger' },
      recovered: { text: 'Marked Recovered', cls: 'text-success' },
      tier_upgraded: { text: 'Tier Upgraded', cls: 'text-brand' },
      dispute_opened: { text: 'Dispute Opened', cls: 'text-warning' },
      dispute_reassigned: { text: 'Dispute Re-Keyed', cls: 'text-success' },
      dispute_rejected: { text: 'Dispute Rejected', cls: 'text-muted' }
    };
    return `
      <div class="timeline">
        ${history
          .slice()
          .reverse()
          .map((ev) => {
            const meta = labels[ev.type] || { text: ev.type, cls: '' };
            return `
              <div class="timeline-item">
                <div>
                  <span class="${meta.cls}" style="font-weight:700;">${escapeHtml(meta.text)}</span>
                  <span class="text-muted"> &middot; Owner: ${escapeHtml(ev.ownerHint)} &middot; </span>
                  <span class="mono text-muted">${escapeHtml(ev.key)}</span>
                  ${ev.note ? `<div class="text-muted" style="margin-top:0.2rem;">${escapeHtml(ev.note)}</div>` : ''}
                </div>
                <div class="text-muted" style="font-variant-numeric:tabular-nums;">${formatDate(ev.at)}</div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  // ---------- PANEL 1: CHECK SERIAL ----------
  async function runSerialCheck(rawSerial) {
    const canonical = normalizeSerial(rawSerial);
    const out = document.getElementById('check-result');
    if (!canonical) { out.innerHTML = ''; return; }

    try {
      const data = await api(`/api/lookup?serial=${encodeURIComponent(canonical)}`);
      if (!data.found) {
        out.innerHTML = `
          <div class="status-card status-success">
            <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:1rem;">
              <div>
                <div class="text-success" style="font-size:0.76rem;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;">&#10003; Not Currently Registered</div>
                <h3 style="margin:0.25rem 0;font-size:1.05rem;">Serial <span class="mono">${escapeHtml(data.canonicalSerial)}</span> is clear</h3>
                <p class="section-desc" style="max-width:560px;">
                  No active verified owner, dispute, or theft report exists in SQLite for this frame serial.
                </p>
              </div>
              <button id="cta-register-checked" type="button" class="btn btn-primary btn-sm">Register ${escapeHtml(data.canonicalSerial)}</button>
            </div>
          </div>
        `;
        document.getElementById('cta-register-checked').addEventListener('click', () => {
          document.getElementById('reg-serial').value = data.canonicalSerial;
          switchTab('register');
          updateRegistrationPreview();
        });
        return;
      }

      const bike = data.asset;
      const isStolen = bike.status === 'stolen';
      const isDisputed = bike.status === 'disputed';
      const cardCls = isStolen || isDisputed ? 'status-danger' : 'status-warning';
      const textCls = isStolen || isDisputed ? 'text-danger' : 'text-warning';

      let heading = '&#128274; Registered to a Verified Unique Owner';
      let copy = `This bicycle is actively registered and cannot be registered again. If purchasing secondhand, ask the seller to transfer it to your verified handle before paying.`;
      if (isStolen) {
        heading = '&#9888; Reported Stolen — Do Not Buy';
        copy = `Flagged STOLEN by its verified owner${bike.stolenLocation ? ` (${escapeHtml(bike.stolenLocation)})` : ''}. Crime ref: <span class="mono" style="font-weight:700;">${escapeHtml(bike.crimeRef || 'On file')}</span>.`;
      } else if (isDisputed) {
        heading = '&#9888; Ownership Under Dispute — Do Not Buy';
        copy = `A verified ownership challenge is open on this serial. All transfers are frozen pending resolution.`;
      } else if (bike.inProbation) {
        heading = '&#9203; Recently Registered (7-Day Anti-Squatting Probation)';
        copy = `Registered recently as ${escapeHtml(bike.verificationLabel)} (${bike.probationHoursRemaining}h probation left). Transfers are locked to block same-day thief resale.`;
      }

      out.innerHTML = `
        <div class="status-card ${cardCls}">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:1rem;">
            <div>
              <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
                <span class="${textCls}" style="font-size:0.76rem;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;">${heading}</span>
                ${tierBadgeHtml(bike.verificationTier, bike.verificationLabel)}
              </div>
              <h3 style="margin:0.35rem 0 0.25rem;font-size:1.08rem;">${escapeHtml(bike.year ? bike.year + ' ' : '')}${escapeHtml(bike.make)} ${escapeHtml(bike.model)}</h3>
              <p style="margin:0;font-size:0.86rem;max-width:620px;">${copy}</p>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:0.45rem;">
              ${!isDisputed ? `<button id="cta-dispute-checked" type="button" class="btn btn-danger btn-sm">Dispute / Claim Bike</button>` : ''}
            </div>
          </div>

          <div class="meta-grid">
            <div>
              <div class="meta-label">Canonical Serial</div>
              <div class="meta-value mono">${escapeHtml(bike.canonicalSerial)}</div>
            </div>
            <div>
              <div class="meta-label">Verified Owner</div>
              <div class="meta-value">${escapeHtml(bike.ownerSurnameHint)} &middot; <span class="mono" style="font-size:0.74rem;">${escapeHtml(bike.ownerHandle)}</span></div>
            </div>
            <div>
              <div class="meta-label">Unique Ownership Key</div>
              <div class="meta-value mono">${escapeHtml(bike.ownershipKey)}</div>
            </div>
            <div>
              <div class="meta-label">ID Method / Registered</div>
              <div class="meta-value">${escapeHtml(methodLabel(bike.ownerVerifiedMethod))} &middot; ${formatDate(bike.registeredAt)}</div>
            </div>
          </div>

          ${bike.notes ? `<div style="margin-top:0.75rem;font-size:0.82rem;"><strong>Notes:</strong> <span class="text-muted">${escapeHtml(bike.notes)}</span></div>` : ''}

          <details style="margin-top:0.85rem;">
            <summary style="font-size:0.8rem;font-weight:600;cursor:pointer;">Provenance Ledger (${bike.history.length} ${bike.history.length === 1 ? 'event' : 'events'})</summary>
            ${renderTimeline(bike.history)}
          </details>
        </div>
      `;

      const dispBtn = document.getElementById('cta-dispute-checked');
      if (dispBtn) {
        dispBtn.addEventListener('click', () => {
          document.getElementById('disp-serial').value = bike.canonicalSerial;
          switchTab('disputes');
        });
      }
    } catch (err) {
      showToast(err.message, 'danger');
    }
  }

  document.getElementById('form-check').addEventListener('submit', (e) => {
    e.preventDefault();
    runSerialCheck(document.getElementById('check-serial').value);
  });

  document.querySelectorAll('.sample-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('check-serial').value = btn.dataset.sample;
      runSerialCheck(btn.dataset.sample);
    });
  });

  // ---------- PANEL 2: REGISTER BIKE ----------
  document.getElementById('toggle-serial-help').addEventListener('click', () => {
    document.getElementById('serial-help-box').classList.toggle('hidden');
  });

  function updateTierPreviewBadge() {
    const me = getActiveUser();
    const receipt = document.getElementById('reg-receipt').value.trim();
    const photoInput = document.getElementById('reg-photo');
    const photoName = photoInput.files && photoInput.files[0] ? photoInput.files[0].name : '';
    const badge = document.getElementById('reg-tier-badge');

    if ((me && me.accountRole === 'dealer') || receipt) {
      badge.className = 'badge badge-success';
      badge.textContent = me && me.accountRole === 'dealer' ? 'Tier 3 · Dealer KYB Genesis (Instant Unlock)' : 'Tier 3 · Purchase Verified (Instant Unlock)';
    } else if (photoName) {
      badge.className = 'badge badge-warning';
      badge.textContent = `Tier 2 · Frame Photo (${photoName} · 7d Probation)`;
    } else {
      badge.className = 'badge badge-danger';
      badge.textContent = 'Tier 1 · Self-Declared (7d Probation)';
    }
  }

  async function updateRegistrationPreview() {
    updateTierPreviewBadge();
    const me = getActiveUser();
    const canonical = normalizeSerial(document.getElementById('reg-serial').value);
    const statusEl = document.getElementById('reg-serial-status');
    const keyPreview = document.getElementById('reg-key-preview');

    statusEl.innerHTML = canonical ? `<span class="text-muted">Canonical ID: <span class="mono">${escapeHtml(canonical)}</span></span>` : '';
    if (canonical && me) {
      const key = await computeOwnershipKey(canonical, me.verifiedSurname);
      keyPreview.innerHTML = `<strong class="text-brand">${escapeHtml(key)}</strong> <span class="text-muted">(${escapeHtml(canonical)} + ${escapeHtml(me.surnameHint)} via ${escapeHtml(me.handle)})</span>`;
    } else {
      keyPreview.textContent = 'Enter a serial number to compute your unique key...';
    }
  }

  document.getElementById('reg-serial').addEventListener('input', updateRegistrationPreview);
  document.getElementById('reg-receipt').addEventListener('input', updateTierPreviewBadge);
  document.getElementById('reg-photo').addEventListener('change', updateTierPreviewBadge);
  document.getElementById('form-register').addEventListener('reset', () => {
    document.getElementById('reg-error-block').classList.add('hidden');
    setTimeout(() => { renderSessionBar(); updateRegistrationPreview(); }, 0);
  });

  document.getElementById('form-register').addEventListener('submit', async (e) => {
    e.preventDefault();
    const me = getActiveUser();
    if (!me) return showToast('Select or verify a unique user first.', 'danger');
    const errBlock = document.getElementById('reg-error-block');
    errBlock.classList.add('hidden');

    const photoInput = document.getElementById('reg-photo');
    const framePhotoRef = photoInput.files && photoInput.files[0] ? photoInput.files[0].name : '';

    try {
      const { asset } = await api('/api/register', {
        method: 'POST',
        body: JSON.stringify({
          userId: me.id,
          serial: document.getElementById('reg-serial').value,
          make: document.getElementById('reg-make').value,
          model: document.getElementById('reg-model').value,
          color: document.getElementById('reg-color').value,
          year: document.getElementById('reg-year').value,
          notes: document.getElementById('reg-notes').value,
          framePhotoRef,
          receiptRef: document.getElementById('reg-receipt').value.trim()
        })
      });

      e.target.reset();
      await refreshSnapshot();
      document.getElementById('check-serial').value = asset.canonicalSerial;
      switchTab('check');
      await runSerialCheck(asset.canonicalSerial);
      showToast(`Registered ${asset.make} ${asset.model} to ${me.handle} (${asset.verificationLabel}).`, 'success');
    } catch (err) {
      errBlock.className = 'status-card status-danger';
      const existing = err.details && err.details.existing;
      errBlock.innerHTML = `
        <div class="text-danger" style="font-weight:700;font-size:0.84rem;margin-bottom:0.25rem;">
          ${err.code === 'SEQUENTIAL_SQUATTING_DETECTED'
            ? 'Anti-Squatting Guard — Sequential Serial Pattern Blocked'
            : err.code === 'QUOTA_EXCEEDED'
            ? 'Anti-Squatting Guard — Personal Account Quota Reached'
            : 'Registration Blocked'}
        </div>
        <p style="margin:0;font-size:0.82rem;">${escapeHtml(err.message)}</p>
        ${existing ? `
          <div style="display:flex;gap:0.5rem;margin-top:0.65rem;flex-wrap:wrap;">
            <button id="btn-inspect-dup" type="button" class="btn btn-secondary btn-sm">Inspect Record</button>
            <button id="btn-dispute-dup" type="button" class="btn btn-danger btn-sm">Dispute Squatting Claim</button>
          </div>
        ` : ''}
      `;
      if (existing) {
        document.getElementById('btn-inspect-dup').addEventListener('click', () => {
          document.getElementById('check-serial').value = existing.canonicalSerial;
          switchTab('check');
          runSerialCheck(existing.canonicalSerial);
        });
        document.getElementById('btn-dispute-dup').addEventListener('click', () => {
          document.getElementById('disp-serial').value = existing.canonicalSerial;
          switchTab('disputes');
        });
      }
    }
  });

  // ---------- PANEL 3: MY BIKES & VERIFIED TRANSFER ----------
  function renderMyBikesPicker() {
    const me = getActiveUser();
    const picker = document.getElementById('my-bikes-picker');
    const ws = document.getElementById('manage-workspace');
    if (!me) {
      picker.innerHTML = '<span class="text-muted">No verified user active.</span>';
      ws.classList.add('hidden');
      return;
    }

    const mine = (cachedSnapshot.assets || []).filter((a) => a.ownerUserId === me.id);
    if (mine.length === 0) {
      picker.innerHTML = `<div class="card-subtle text-muted" style="font-size:0.82rem;width:100%;">No bicycles currently owned by <strong>${escapeHtml(me.givenName)} ${escapeHtml(me.verifiedSurname)}</strong> (${escapeHtml(me.handle)}). Switch accounts above or register a bike.</div>`;
      ws.classList.add('hidden');
      return;
    }

    if (!mine.some((b) => b.canonicalSerial === selectedManageSerial)) {
      selectedManageSerial = mine[0].canonicalSerial;
    }

    picker.innerHTML = mine
      .map(
        (b) => `
          <button type="button" class="btn btn-sm my-bike-btn ${b.canonicalSerial === selectedManageSerial ? 'btn-primary' : 'btn-secondary'}" data-serial="${escapeHtml(b.canonicalSerial)}">
            <span class="mono">${escapeHtml(b.canonicalSerial)}</span> &middot; ${escapeHtml(b.make)} ${escapeHtml(b.model)}
          </button>
        `
      )
      .join('');

    picker.querySelectorAll('.my-bike-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedManageSerial = btn.dataset.serial;
        renderMyBikesPicker();
      });
    });

    const selectedBike = mine.find((b) => b.canonicalSerial === selectedManageSerial);
    if (selectedBike) renderManageWorkspace(selectedBike);
  }

  function renderManageWorkspace(bike) {
    const me = getActiveUser();
    const ws = document.getElementById('manage-workspace');
    const isStolen = bike.status === 'stolen';
    const isDisputed = bike.status === 'disputed';
    const otherUsers = (cachedSnapshot.users || []).filter((u) => u.id !== me.id);

    ws.innerHTML = `
      <div class="card">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:0.75rem;padding-bottom:0.9rem;border-bottom:1px solid var(--border-subtle);margin-bottom:1rem;">
          <div>
            <div class="text-success" style="font-size:0.76rem;font-weight:700;">&#10003; Passkey Session Verified (${escapeHtml(me.handle)})</div>
            <h3 style="margin:0.2rem 0 0;font-size:1.05rem;">
              ${escapeHtml(bike.year ? bike.year + ' ' : '')}${escapeHtml(bike.make)} ${escapeHtml(bike.model)}
              <span class="mono text-muted" style="font-size:0.82rem;margin-left:0.35rem;">${escapeHtml(bike.canonicalSerial)}</span>
            </h3>
          </div>
          <div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
            ${tierBadgeHtml(bike.verificationTier, bike.verificationLabel)}
            ${statusBadgeHtml(bike)}
          </div>
        </div>

        ${bike.inProbation ? `
          <div class="status-card status-warning" style="margin-bottom:1rem;padding:0.9rem 1rem;">
            <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:0.75rem;">
              <div style="font-size:0.82rem;">
                <strong class="text-warning">7-Day Transfer Probation Active (${bike.probationHoursRemaining}h left):</strong>
                Transfers are locked until probation clears or you upgrade to Tier 3 Purchase-Verified.
              </div>
              <button id="btn-fast-forward" type="button" class="btn btn-secondary btn-sm">Test: Simulate +8 Days Elapsed</button>
            </div>
          </div>
        ` : ''}

        <div class="grid-2">
          <form id="form-transfer" class="card-subtle" style="display:flex;flex-direction:column;gap:0.75rem;">
            <div>
              <h4 style="margin:0 0 0.2rem;font-size:0.92rem;">Transfer to Verified Buyer Handle</h4>
              <p class="section-desc">Only verified unique users can receive ownership. The new key automatically binds to the buyer's legal surname.</p>
            </div>
            <div class="field">
              <label for="xfer-buyer-handle">Buyer's Verified Handle *</label>
              <input id="xfer-buyer-handle" type="text" required placeholder="e.g. ILMB-ALVARE-06" class="input mono uppercase-input" ${bike.inProbation || isDisputed ? 'disabled' : ''} />
              <div style="display:flex;flex-wrap:wrap;gap:0.35rem;margin-top:0.25rem;">
                ${otherUsers.slice(0, 3).map((u) => `<button type="button" class="chip buyer-chip" data-handle="${escapeHtml(u.handle)}" ${bike.inProbation || isDisputed ? 'disabled' : ''}>${escapeHtml(u.handle)} (${escapeHtml(u.surnameHint)})</button>`).join('')}
              </div>
            </div>
            <div id="xfer-buyer-status" class="field-hint"></div>
            <div class="field">
              <label for="xfer-note">Transfer Note (Optional)</label>
              <input id="xfer-note" type="text" placeholder="e.g. Verified in-person sale" class="input" ${bike.inProbation || isDisputed ? 'disabled' : ''} />
            </div>
            <button type="submit" class="btn btn-primary btn-sm" ${bike.inProbation || isDisputed ? 'disabled' : ''}>Transfer Ownership to Verified Buyer</button>
          </form>

          <div style="display:flex;flex-direction:column;gap:0.85rem;">
            ${bike.verificationTier < 3 ? `
              <form id="form-upgrade-tier" class="card-subtle" style="display:flex;flex-direction:column;gap:0.65rem;">
                <div>
                  <h4 style="margin:0 0 0.15rem;font-size:0.92rem;">Upgrade Verification Tier</h4>
                  <p class="section-desc">Add a receipt reference to reach Tier 3 and clear transfer probation immediately.</p>
                </div>
                <input id="upg-receipt" type="text" required placeholder="e.g. INV-SHOP-2026-412" class="input mono" />
                <button type="submit" class="btn btn-primary btn-sm">Upgrade to Tier 3 Purchase-Verified</button>
              </form>
            ` : ''}

            <form id="form-theft-toggle" class="card-subtle" style="display:flex;flex-direction:column;gap:0.65rem;">
              <div>
                <h4 style="margin:0 0 0.15rem;font-size:0.92rem;">${isStolen ? 'Mark Bicycle Recovered' : 'Report Bicycle Stolen'}</h4>
                <p class="section-desc">${isStolen ? 'Clear the theft alert.' : 'Warn any buyer checking this serial number.'}</p>
              </div>
              ${isStolen
                ? `<div class="status-card status-danger" style="padding:0.65rem;font-size:0.8rem;">
                     <div><strong>Crime Ref:</strong> <span class="mono">${escapeHtml(bike.crimeRef || 'None')}</span></div>
                     <div><strong>Location:</strong> ${escapeHtml(bike.stolenLocation || 'Unspecified')}</div>
                   </div>`
                : `<input id="theft-ref" type="text" placeholder="Police / Crime Ref (optional)" class="input mono" ${isDisputed ? 'disabled' : ''} />
                   <input id="theft-loc" type="text" placeholder="Last seen location (optional)" class="input" ${isDisputed ? 'disabled' : ''} />`}
              <button type="submit" class="btn btn-sm ${isStolen ? 'btn-success' : 'btn-danger'}" ${isDisputed ? 'disabled' : ''}>
                ${isStolen ? 'Clear Stolen Flag (Recovered)' : 'Flag as Stolen'}
              </button>
            </form>
          </div>
        </div>

        <div style="margin-top:1.1rem;padding-top:0.9rem;border-top:1px solid var(--border-subtle);">
          <div style="font-size:0.8rem;font-weight:700;color:var(--text-secondary);">Provenance Ledger</div>
          ${renderTimeline(bike.history)}
        </div>
      </div>
    `;
    ws.classList.remove('hidden');

    const buyerInput = document.getElementById('xfer-buyer-handle');
    const buyerStatus = document.getElementById('xfer-buyer-status');

    async function previewBuyerHandle() {
      const h = buyerInput.value.trim().toUpperCase();
      if (!h) { buyerStatus.textContent = ''; return; }
      try {
        const { buyer } = await api(`/api/users/handle/${encodeURIComponent(h)}`);
        buyerStatus.innerHTML = `<span class="text-success" style="font-weight:600;">&#10003; Verified Buyer Found: ${escapeHtml(buyer.handle)} (${escapeHtml(buyer.surnameHint)} &middot; ${escapeHtml(methodLabel(buyer.verificationMethod))})</span>`;
      } catch {
        buyerStatus.innerHTML = `<span class="text-danger">Handle not found among verified users.</span>`;
      }
    }

    buyerInput.addEventListener('blur', previewBuyerHandle);
    ws.querySelectorAll('.buyer-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        buyerInput.value = chip.dataset.handle;
        previewBuyerHandle();
      });
    });

    const ffBtn = document.getElementById('btn-fast-forward');
    if (ffBtn) {
      ffBtn.addEventListener('click', async () => {
        try {
          await api('/api/probation-bypass', { method: 'POST', body: JSON.stringify({ serial: bike.canonicalSerial, userId: me.id }) });
          await refreshSnapshot();
          showToast('Simulated +8 days elapsed — transfer probation cleared.', 'success');
        } catch (err) { showToast(err.message, 'danger'); }
      });
    }

    const upgForm = document.getElementById('form-upgrade-tier');
    if (upgForm) {
      upgForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('/api/upgrade-tier', {
            method: 'POST',
            body: JSON.stringify({ serial: bike.canonicalSerial, userId: me.id, receiptRef: document.getElementById('upg-receipt').value.trim() })
          });
          await refreshSnapshot();
          showToast('Upgraded to Tier 3 Purchase-Verified — transfer unlocked.', 'success');
        } catch (err) { showToast(err.message, 'danger'); }
      });
    }

    document.getElementById('form-transfer').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const { asset } = await api('/api/transfer', {
          method: 'POST',
          body: JSON.stringify({
            serial: bike.canonicalSerial,
            sellerUserId: me.id,
            buyerHandle: buyerInput.value.trim(),
            note: document.getElementById('xfer-note').value.trim()
          })
        });
        await refreshSnapshot();
        document.getElementById('check-serial').value = asset.canonicalSerial;
        switchTab('check');
        await runSerialCheck(asset.canonicalSerial);
        showToast(`Transferred ${asset.canonicalSerial} to verified buyer ${asset.ownerHandle}.`, 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    });

    document.getElementById('form-theft-toggle').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const { asset } = await api('/api/theft', {
          method: 'POST',
          body: JSON.stringify({
            serial: bike.canonicalSerial,
            userId: me.id,
            crimeRef: document.getElementById('theft-ref') ? document.getElementById('theft-ref').value.trim() : '',
            stolenLocation: document.getElementById('theft-loc') ? document.getElementById('theft-loc').value.trim() : ''
          })
        });
        await refreshSnapshot();
        showToast(asset.status === 'stolen' ? `Flagged ${asset.canonicalSerial} as STOLEN.` : `Marked ${asset.canonicalSerial} recovered.`, asset.status === 'stolen' ? 'warning' : 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    });
  }

  // ---------- PANEL 4: DISPUTES ----------
  document.getElementById('btn-prefill-dispute-demo').addEventListener('click', () => {
    const alvarez = (cachedSnapshot.users || []).find((u) => u.handle === 'ILMB-ALVARE-06');
    if (alvarez) {
      activeUserId = alvarez.id;
      renderSessionBar();
    }
    document.getElementById('disp-serial').value = 'SQT774201A';
    document.getElementById('disp-receipt').value = 'INV-SC-2025-8821';
    document.getElementById('disp-reason').value = 'Original owner with Santa Cruz dealer invoice; stolen before I registered it.';
  });

  document.getElementById('form-open-dispute').addEventListener('submit', async (e) => {
    e.preventDefault();
    const me = getActiveUser();
    if (!me) return showToast('A verified account is required to open a dispute.', 'danger');
    const photoInput = document.getElementById('disp-photo');
    const photoRef = photoInput.files && photoInput.files[0] ? photoInput.files[0].name : '';
    try {
      const result = await api('/api/disputes', {
        method: 'POST',
        body: JSON.stringify({
          serial: document.getElementById('disp-serial').value,
          claimantUserId: me.id,
          receiptRef: document.getElementById('disp-receipt').value.trim(),
          photoRef,
          reason: document.getElementById('disp-reason').value.trim()
        })
      });
      e.target.reset();
      renderSessionBar();
      await refreshSnapshot();
      showToast(`Dispute #${result.challengeId} opened by ${me.handle}. Transfers frozen.`, 'warning');
    } catch (err) { showToast(err.message, 'danger'); }
  });

  function renderDisputesQueue() {
    const el = document.getElementById('disputes-queue');
    const challenges = cachedSnapshot.challenges || [];
    if (challenges.length === 0) {
      el.innerHTML = `<div class="card-subtle text-muted" style="font-size:0.84rem;text-align:center;">No ownership disputes yet. Click the demo button above to challenge <code>SQT774201A</code> as Elena Alvarez!</div>`;
      return;
    }

    el.innerHTML = challenges
      .map((c) => {
        const isOpen = c.status === 'open';
        const statusBadge = isOpen
          ? '<span class="badge badge-warning">Open · Frozen</span>'
          : c.status === 'approved'
          ? '<span class="badge badge-success">Approved · Re-Keyed</span>'
          : '<span class="badge badge-danger">Rejected</span>';
        return `
          <div class="card-subtle" style="display:flex;flex-direction:column;gap:0.65rem;">
            <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:0.5rem;">
              <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
                <span class="mono" style="font-weight:700;">#${c.id} · ${escapeHtml(c.canonicalSerial)}</span>
                <span style="font-weight:600;">${escapeHtml(c.make)} ${escapeHtml(c.model)}</span>
                ${statusBadge}
              </div>
              <span class="text-muted" style="font-size:0.76rem;">${formatDate(c.createdAt)}</span>
            </div>
            <div style="font-size:0.82rem;">
              <div><strong>Current:</strong> ${escapeHtml(c.currentOwnerHint)} (<span class="mono">${escapeHtml(c.currentOwnerHandle)}</span>, Tier ${c.currentOwnerTier}) &rarr; <strong>Claimant:</strong> ${escapeHtml(c.claimantSurnameHint)} (<span class="mono">${escapeHtml(c.claimantHandle)}</span>, Tier ${c.evidenceTier}${c.receiptRef ? `, Receipt: <span class="mono">${escapeHtml(c.receiptRef)}</span>` : ''})</div>
              <div class="text-muted" style="margin-top:0.25rem;">${escapeHtml(c.reason)}</div>
              ${c.resolutionNote ? `<div style="margin-top:0.25rem;"><strong>Resolution:</strong> ${escapeHtml(c.resolutionNote)}</div>` : ''}
            </div>
            ${isOpen ? `
              <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
                <button type="button" class="btn btn-success btn-sm resolve-btn" data-id="${c.id}" data-decision="approve">Approve &amp; Atomic Re-Key</button>
                <button type="button" class="btn btn-danger btn-sm resolve-btn" data-id="${c.id}" data-decision="reject">Reject Claim</button>
              </div>
            ` : ''}
          </div>
        `;
      })
      .join('');

    el.querySelectorAll('.resolve-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const decision = btn.dataset.decision;
        try {
          const { asset } = await api(`/api/disputes/${btn.dataset.id}/resolve`, {
            method: 'POST',
            body: JSON.stringify({
              decision,
              reviewerNote: decision === 'approve' ? 'Verified claimant proof superseded squatted record; re-keyed single unique ID.' : 'Insufficient proof.'
            })
          });
          await refreshSnapshot();
          showToast(decision === 'approve' ? `Re-keyed ${asset.canonicalSerial} to ${asset.ownerHandle}.` : `Rejected dispute on ${asset.canonicalSerial}.`, decision === 'approve' ? 'success' : 'warning');
        } catch (err) { showToast(err.message, 'danger'); }
      });
    });
  }

  // ---------- PANEL 5: VERIFY NEW UNIQUE USER ----------
  document.getElementById('btn-test-dup-id').addEventListener('click', () => {
    document.getElementById('usr-given').value = 'Duplicate';
    document.getElementById('usr-surname').value = 'Attempt';
    document.getElementById('usr-country').value = 'GB';
    document.getElementById('usr-idtype').value = 'passport';
    document.getElementById('usr-docid').value = 'GB771029401'; // Priya Patel's passport!
    document.getElementById('usr-phone').value = '+447700988888';
    document.getElementById('usr-role').value = 'personal';
  });

  document.getElementById('btn-test-voip').addEventListener('click', () => {
    document.getElementById('usr-given').value = 'Burner';
    document.getElementById('usr-surname').value = 'Tester';
    document.getElementById('usr-country').value = 'US';
    document.getElementById('usr-idtype').value = 'passport';
    document.getElementById('usr-docid').value = 'US99887766';
    document.getElementById('usr-phone').value = '+14155550199'; // Blocked VoIP test range
    document.getElementById('usr-role').value = 'personal';
  });

  document.getElementById('form-verify-user').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBlock = document.getElementById('usr-error-block');
    errBlock.classList.add('hidden');
    try {
      const { user } = await api('/api/users/verify', {
        method: 'POST',
        body: JSON.stringify({
          givenName: document.getElementById('usr-given').value.trim(),
          verifiedSurname: document.getElementById('usr-surname').value.trim(),
          country: document.getElementById('usr-country').value,
          idType: document.getElementById('usr-idtype').value,
          docId: document.getElementById('usr-docid').value.trim(),
          phone: document.getElementById('usr-phone').value.trim(),
          accountRole: document.getElementById('usr-role').value
        })
      });
      e.target.reset();
      activeUserId = user.id;
      await refreshSnapshot();
      showToast(`Verified unique user ${user.handle} (${user.identityNullifier}). Switched active Passkey!`, 'success');
    } catch (err) {
      errBlock.className = 'status-card status-danger';
      errBlock.innerHTML = `<div class="text-danger" style="font-weight:700;font-size:0.84rem;">${escapeHtml(err.code)}</div><p style="margin:0.2rem 0 0;font-size:0.82rem;">${escapeHtml(err.message)}</p>`;
    }
  });

  function renderUsersList() {
    const el = document.getElementById('users-list');
    const users = cachedSnapshot.users || [];
    el.innerHTML = users
      .map(
        (u) => `
          <div class="card-subtle" style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:0.65rem;font-size:0.8rem;">
            <div>
              <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
                <strong>${escapeHtml(u.givenName)} ${escapeHtml(u.verifiedSurname)}</strong>
                <span class="mono">${escapeHtml(u.handle)}</span>
                <span class="badge ${u.accountRole === 'dealer' ? 'badge-warning' : 'badge-success'}">${escapeHtml(methodLabel(u.verificationMethod))}</span>
              </div>
              <div class="text-muted" style="font-size:0.75rem;margin-top:0.2rem;">
                Nullifier: <span class="mono">${escapeHtml(u.identityNullifier)}</span> &middot;
                Phone Hash: <span class="mono">${escapeHtml(u.phoneHash)}</span> &middot;
                Passkey: <span class="mono">${escapeHtml(u.passkeyId)}</span> &middot;
                Bikes: <strong>${u.registeredBikesCount}</strong>
              </div>
            </div>
            <button type="button" class="btn btn-sm ${u.id === activeUserId ? 'btn-primary' : 'btn-secondary'} switch-user-btn" data-id="${u.id}">
              ${u.id === activeUserId ? 'Active Passkey' : 'Sign In'}
            </button>
          </div>
        `
      )
      .join('');

    el.querySelectorAll('.switch-user-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeUserId = Number(btn.dataset.id);
        renderSessionBar();
        renderUsersList();
      });
    });
  }

  // ---------- PANEL 6: SQLITE INSPECTOR ----------
  function renderRegistryList() {
    const q = (document.getElementById('registry-search').value || '').trim().toLowerCase();
    document.querySelectorAll('.filter-btn').forEach((btn) => {
      const active = btn.dataset.filter === registryFilter;
      btn.classList.toggle('btn-primary', active);
      btn.classList.toggle('btn-secondary', !active);
    });

    const items = (cachedSnapshot.assets || []).filter((bike) => {
      if (registryFilter !== 'all' && bike.status !== registryFilter) return false;
      if (!q) return true;
      return `${bike.canonicalSerial} ${bike.make} ${bike.model} ${bike.ownerHandle} ${bike.ownerSurnameHint}`.toLowerCase().includes(q);
    });

    const listEl = document.getElementById('registry-list');
    if (items.length === 0) {
      listEl.innerHTML = `<div class="card text-muted" style="text-align:center;font-size:0.86rem;">No SQLite rows match your filter.</div>`;
      return;
    }

    listEl.innerHTML = items
      .map(
        (bike) => `
          <article class="card" style="padding:1.1rem 1.25rem;">
            <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:0.85rem;">
              <div>
                <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;margin-bottom:0.25rem;">
                  <span class="mono" style="font-weight:700;font-size:0.95rem;">${escapeHtml(bike.canonicalSerial)}</span>
                  ${statusBadgeHtml(bike)}
                  ${tierBadgeHtml(bike.verificationTier, `Tier ${bike.verificationTier}`)}
                </div>
                <div style="font-weight:600;margin-bottom:0.25rem;">
                  ${escapeHtml(bike.year ? bike.year + ' ' : '')}${escapeHtml(bike.make)} ${escapeHtml(bike.model)}
                  ${bike.color ? `<span class="text-muted" style="font-weight:400;"> &middot; ${escapeHtml(bike.color)}</span>` : ''}
                </div>
                <div class="text-muted" style="font-size:0.78rem;display:flex;flex-wrap:wrap;gap:0.75rem;">
                  <span>Owner: <strong style="color:var(--text-primary);">${escapeHtml(bike.ownerSurnameHint)}</strong> (<span class="mono">${escapeHtml(bike.ownerHandle)}</span>)</span>
                  <span>Key: <span class="mono">${escapeHtml(bike.ownershipKey)}</span></span>
                  <span>Registered: ${formatDate(bike.registeredAt)}</span>
                </div>
              </div>
              <div style="display:flex;gap:0.4rem;flex-wrap:wrap;">
                <button type="button" class="btn btn-secondary btn-sm reg-row-btn" data-action="check" data-serial="${escapeHtml(bike.canonicalSerial)}">Check</button>
                <button type="button" class="btn btn-danger btn-sm reg-row-btn" data-action="dispute" data-serial="${escapeHtml(bike.canonicalSerial)}">Dispute</button>
              </div>
            </div>
            <details style="margin-top:0.7rem;">
              <summary class="text-muted" style="font-size:0.78rem;cursor:pointer;">Provenance history (${bike.history.length})</summary>
              ${renderTimeline(bike.history)}
            </details>
          </article>
        `
      )
      .join('');

    listEl.querySelectorAll('.reg-row-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.action === 'check') {
          document.getElementById('check-serial').value = btn.dataset.serial;
          switchTab('check');
          runSerialCheck(btn.dataset.serial);
        } else {
          document.getElementById('disp-serial').value = btn.dataset.serial;
          switchTab('disputes');
        }
      });
    });
  }

  document.querySelectorAll('.filter-btn').forEach((btn) => {
    btn.addEventListener('click', () => { registryFilter = btn.dataset.filter; renderRegistryList(); });
  });
  document.getElementById('registry-search').addEventListener('input', renderRegistryList);

  // ---------- Reset ----------
  document.getElementById('btn-reset-demo').addEventListener('click', async () => {
    try {
      await api('/api/reset', { method: 'POST' });
      activeUserId = null;
      selectedManageSerial = null;
      document.getElementById('check-serial').value = '';
      document.getElementById('check-result').innerHTML = '';
      await refreshSnapshot();
      showToast('SQLite database reset to seeded verified users and bicycles.', 'success');
    } catch (err) { showToast(err.message, 'danger'); }
  });

  // ---------- Init ----------
  (async function init() {
    try {
      await refreshSnapshot();
      switchTab('check');
    } catch {
      document.getElementById('header-stats').textContent = 'SQLite server offline';
      document.getElementById('pwa-status').textContent = 'Run `npm start` to connect SQLite backend';
      showToast('Could not reach SQLite API. Run `npm start`.', 'danger');
    }
  })();
})();
