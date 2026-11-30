/**
 * Main UI & 4-phase controller for "Pick'Em":
 *   1. Lobby      (Host builds multi-tag matchup slate: Tag + Team A vs Team B)
 *   2. Predicting (Everyone submits secret winner + whole-number margin)
 *   3. Scoring    (Picks frozen & still sealed; host inputs real outcomes)
 *   4. Results    (Ranked by correct winners -> lowest signed margin distance + Save Image PNG)
 */

import { FIREBASE_CONFIG as FILE_FIREBASE_CONFIG } from '../config.js';
import {
  AVATAR_COLORS,
  MAX_GAMES_PER_ROUND,
  MAX_MARGIN,
  MAX_NAME_LEN,
  MAX_TAG_LEN,
  MAX_TEAM_LEN,
  MAX_TITLE_LEN,
  MIN_MARGIN,
  QUICK_MARGINS,
  QUICK_TAGS,
  SAMPLE_SLATES,
  buildShareSummary,
  computePickemResults,
  formatCompactPick,
  formatOutcomeLabel,
  formatRoomCode,
  getInitials,
  getOrderedGames,
  isValidMargin,
  isValidRoomCode,
  normalizeRoomCode,
  sanitizeName,
  validateActualResults,
  validatePlayerPicks,
  validateSlateGames,
} from './engine.js';
import { canNativeShareFile, renderPickemShareImage } from './share-image.js';
import {
  FirebaseTransport,
  isValidFirebaseConfig,
  loadStoredFirebaseConfig,
  parseFirebaseConfigInput,
  saveStoredFirebaseConfig,
} from './transport-firebase.js';
import { LocalTransport } from './transport-local.js';
import {
  ICONS,
  confirmDialog,
  copyToClipboard,
  esc,
  openModal,
  renderAvatar,
  showToast,
} from './ui.js';

const PROFILE_KEY = 'pickem:profile';
const ACTIVE_ROOM_KEY = 'pickem:active-room';

const appState = {
  transport: null,
  uid: null,
  configSource: 'none',
  activeConfig: null,

  profile: loadProfile(),
  landingTab: 'create',
  joinCodeInput: '',
  entryError: '',
  busy: false,

  roomCode: null,
  unsubRoom: null,
  snapshot: null,
  lastViewKey: null,

  // Host lobby draft slate (local authoritative while typing)
  draftRoomCode: null,
  draftTitle: '',
  draftRevealPicks: true,
  draftGames: [
    { tag: 'NBA', teamA: '', teamB: '' },
    { tag: 'NBA', teamA: '', teamB: '' },
  ],
  draftSyncTimer: null,
  sampleIdx: 0,
  lastFocusedTagIdx: 0,

  // Active prediction draft (gameId -> { winner, margin })
  activeRoundId: null,
  draftPicks: {},
  editingSubmitted: false,
  submittingPicks: false,

  // Host actual results draft (gameId -> { winner, margin })
  scoringRoundId: null,
  draftActuals: {},
  publishingActuals: false,
};

function loadProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      return {
        name: sanitizeName(p.name || ''),
        colorIndex: Number.isInteger(p.colorIndex)
          ? Math.max(0, Math.min(AVATAR_COLORS.length - 1, p.colorIndex))
          : 0,
      };
    }
  } catch {
    // Ignore
  }
  return { name: '', colorIndex: Math.floor(Math.random() * AVATAR_COLORS.length) };
}

function saveProfile() {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(appState.profile));
  } catch {
    // Non-fatal
  }
}

function getRoomInviteUrl(code) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', normalizeRoomCode(code));
  return url.toString();
}

function syncUrlRoomParam(code) {
  const url = new URL(window.location.href);
  if (code) url.searchParams.set('room', normalizeRoomCode(code));
  else url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());
}

function resolveInitialConfig() {
  if (isValidFirebaseConfig(FILE_FIREBASE_CONFIG)) {
    return { source: 'file', config: FILE_FIREBASE_CONFIG };
  }
  const stored = loadStoredFirebaseConfig();
  if (stored) return { source: 'browser', config: stored };
  return { source: 'none', config: null };
}

async function initTransport(configObj = null, source = 'none') {
  if (appState.unsubRoom) {
    appState.unsubRoom();
    appState.unsubRoom = null;
  }
  if (appState.transport) {
    appState.transport.dispose();
    appState.transport = null;
  }

  if (configObj && isValidFirebaseConfig(configObj)) {
    const fb = new FirebaseTransport(configObj);
    try {
      const uid = await fb.init();
      appState.transport = fb;
      appState.uid = uid;
      appState.activeConfig = configObj;
      appState.configSource = source;
      updateConnectionPill();
      return;
    } catch (err) {
      fb.dispose();
      console.error('Firebase init failed, falling back to Local Demo:', err);
      showToast(`Firebase failed (${err.message || 'check config'}). Using Local Demo.`, 'error', 4200);
    }
  }

  const local = new LocalTransport();
  appState.uid = await local.init();
  appState.transport = local;
  appState.activeConfig = null;
  appState.configSource = 'none';
  updateConnectionPill();
}

function updateConnectionPill() {
  const pill = document.getElementById('btn-connection-status');
  const label = document.getElementById('conn-pill-label');
  if (!pill || !label) return;
  const isOnline = appState.transport && appState.transport.mode === 'firebase';
  pill.classList.toggle('is-online', Boolean(isOnline));
  if (appState.roomCode && window.innerWidth <= 460) {
    label.textContent = isOnline ? 'Online' : 'Demo';
  } else {
    label.textContent = isOnline ? 'Online · Firebase' : 'Local Demo';
  }
}

function renderTopbarRoomActions() {
  updateConnectionPill();
  const container = document.getElementById('topbar-actions');
  if (!container) return;
  container.querySelectorAll('.room-top-item').forEach((el) => el.remove());

  if (appState.roomCode && appState.snapshot && appState.snapshot.exists) {
    const chip = document.createElement('span');
    chip.className = 'room-chip room-top-item';
    chip.textContent = formatRoomCode(appState.roomCode);
    chip.title = 'Current room code';
    container.prepend(chip);

    const leaveBtn = document.createElement('button');
    leaveBtn.type = 'button';
    leaveBtn.className = 'btn btn-ghost btn-sm room-top-item';
    leaveBtn.id = 'btn-top-leave';
    leaveBtn.textContent = 'Leave';
    leaveBtn.addEventListener('click', handleLeaveRoom);
    container.appendChild(leaveBtn);
  }
}

function getSortedMembers(membersMap = {}) {
  return Object.values(membersMap)
    .filter(Boolean)
    .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0) || a.name.localeCompare(b.name));
}

function isHost(snap) {
  return Boolean(snap && snap.meta && snap.meta.hostUid === appState.uid);
}

function getCurrentRound(snap) {
  if (!snap || !snap.meta || !snap.meta.currentRoundId || !snap.rounds) return null;
  return snap.rounds[snap.meta.currentRoundId] || null;
}

function getCompletedRounds(snap, excludeId = null) {
  if (!snap || !snap.rounds) return [];
  return Object.values(snap.rounds)
    .filter((r) => r && r.phase === 'results' && r.id !== excludeId)
    .sort((a, b) => (b.number || 0) - (a.number || 0));
}

function hydrateHostDraftFromSnap(snap) {
  if (!snap || !snap.meta) return;
  if (appState.draftRoomCode === snap.meta.code) return;
  appState.draftRoomCode = snap.meta.code;
  appState.draftTitle = snap.meta.draftTitle || '';
  appState.draftRevealPicks = snap.meta.draftRevealPicks !== false;
  const remoteGames = Array.isArray(snap.meta.draftGames)
    ? snap.meta.draftGames
    : snap.meta.draftGames
      ? Object.values(snap.meta.draftGames)
      : [];
  appState.draftGames =
    remoteGames.length > 0
      ? remoteGames.map((g) => ({
          tag: g.tag || '',
          teamA: g.teamA || '',
          teamB: g.teamB || '',
        }))
      : [
          { tag: 'NBA', teamA: '', teamB: '' },
          { tag: 'NBA', teamA: '', teamB: '' },
        ];
}

function enterRoomSubscription(code) {
  if (appState.unsubRoom) {
    appState.unsubRoom();
    appState.unsubRoom = null;
  }
  appState.roomCode = normalizeRoomCode(code);
  try {
    sessionStorage.setItem(ACTIVE_ROOM_KEY, appState.roomCode);
  } catch {
    // Non-fatal
  }
  syncUrlRoomParam(appState.roomCode);

  appState.unsubRoom = appState.transport.subscribeRoom(
    appState.roomCode,
    (snap) => {
      appState.snapshot = snap;
      if (!snap.exists) {
        const prev = appState.roomCode;
        exitRoomLocalState(false);
        showToast(`Room ${formatRoomCode(prev)} was closed by the host.`, 'neutral', 3400);
        render();
        return;
      }

      if (snap.members && Object.keys(snap.members).length > 0 && !snap.members[appState.uid]) {
        exitRoomLocalState(false);
        showToast('You are no longer in that room.', 'error', 3400);
        render();
        return;
      }

      if (isHost(snap)) {
        hydrateHostDraftFromSnap(snap);
      }

      const round = getCurrentRound(snap);
      if (snap.meta.phase === 'predicting' && round && appState.activeRoundId !== round.id) {
        appState.activeRoundId = round.id;
        appState.draftPicks = {};
        appState.editingSubmitted = false;
      }
      if (snap.meta.phase === 'scoring' && round && appState.scoringRoundId !== round.id) {
        appState.scoringRoundId = round.id;
        appState.draftActuals = {};
      }
      if (snap.meta.phase === 'lobby') {
        appState.activeRoundId = null;
        appState.scoringRoundId = null;
      }

      render();
    },
    (err) => {
      console.error('Room listener error:', err);
      showToast(err.message || 'Connection issue with room.', 'error', 3500);
    }
  );
}

function exitRoomLocalState(clearUrl = true) {
  if (appState.unsubRoom) {
    appState.unsubRoom();
    appState.unsubRoom = null;
  }
  clearTimeout(appState.draftSyncTimer);
  appState.roomCode = null;
  appState.snapshot = null;
  appState.lastViewKey = null;
  appState.draftRoomCode = null;
  appState.draftTitle = '';
  appState.draftRevealPicks = true;
  appState.draftGames = [
    { tag: 'NBA', teamA: '', teamB: '' },
    { tag: 'NBA', teamA: '', teamB: '' },
  ];
  appState.activeRoundId = null;
  appState.draftPicks = {};
  appState.editingSubmitted = false;
  appState.scoringRoundId = null;
  appState.draftActuals = {};
  try {
    sessionStorage.removeItem(ACTIVE_ROOM_KEY);
  } catch {
    // Ignore
  }
  if (clearUrl) syncUrlRoomParam(null);
  renderTopbarRoomActions();
}

function render() {
  const stage = document.getElementById('main-stage');
  if (!stage) return;
  renderTopbarRoomActions();

  if (!appState.roomCode || !appState.snapshot || !appState.snapshot.exists) {
    appState.lastViewKey = 'home';
    renderLanding(stage);
    return;
  }

  const snap = appState.snapshot;
  const phase = snap.meta.phase || 'lobby';
  if (phase === 'predicting') renderPredicting(stage, snap);
  else if (phase === 'scoring') renderScoring(stage, snap);
  else if (phase === 'results') renderResults(stage, snap);
  else renderLobby(stage, snap);
}

/* ==========================================================================
   1. Landing Screen
   ========================================================================== */

function renderLanding(stage) {
  const isJoin = appState.landingTab === 'join';
  const isOnline = appState.transport && appState.transport.mode === 'firebase';
  const swatchButtons = AVATAR_COLORS.map((color, idx) => {
    const selected = appState.profile.colorIndex === idx;
    const initials = getInitials(appState.profile.name || 'You');
    return `
      <button
        type="button"
        class="swatch ${selected ? 'is-selected' : ''}"
        data-color-idx="${idx}"
        style="background:${color.bg};color:${color.fg}"
        aria-label="${esc(color.label)} badge color"
        aria-pressed="${selected}"
      >${selected ? esc(initials) : ''}</button>
    `;
  }).join('');

  stage.innerHTML = `
    <div class="view-stack">
      <section class="hero-header">
        <h1 class="hero-title">Call the winners. Nail the margin.</h1>
        <p class="hero-sub">
          Mix NBA, MLB, NFL, or any matchups in one round. Everyone submits secret winner
          &amp; margin picks — sealed even from the host — then enter final scores to crown the sharpest predictor.
        </p>
        <div class="sample-slate-strip" aria-hidden="true">
          <span class="sample-match-chip"><span class="sport-tag">NBA</span> SAS vs OKC <span class="pick-hint">SAS +5</span></span>
          <span class="sample-match-chip"><span class="sport-tag">NBA</span> NYK vs CLE <span class="pick-hint">CLE +8</span></span>
          <span class="sample-match-chip"><span class="sport-tag">MLB</span> LAD vs NYY <span class="pick-hint">LAD +2</span></span>
        </div>
      </section>

      ${
        !isOnline
          ? `
          <div class="subtle-banner">
            <div>
              <strong>Local Demo Mode active.</strong> Test immediately across browser tabs or with simulated players.
              Ready for friends across different Wi-Fi / 5G?
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-banner-setup">
              Connect Firebase
            </button>
          </div>`
          : ''
      }

      <section class="card entry-card" aria-label="Create or join a room">
        <div class="entry-tabs" role="tablist">
          <button type="button" class="entry-tab ${!isJoin ? 'is-active' : ''}" id="tab-create" role="tab" aria-selected="${!isJoin}">Create a Room</button>
          <button type="button" class="entry-tab ${isJoin ? 'is-active' : ''}" id="tab-join" role="tab" aria-selected="${isJoin}">Join a Room</button>
        </div>

        <form class="entry-form" id="entry-form" novalidate>
          ${
            isJoin
              ? `
              <div class="field">
                <label class="field-label" for="input-room-code">
                  Room code
                  <span class="field-hint">6 letters &amp; numbers from your host</span>
                </label>
                <input
                  id="input-room-code"
                  class="input input-code"
                  type="text"
                  maxlength="7"
                  autocomplete="off"
                  autocapitalize="characters"
                  placeholder="K7M-9P2"
                  value="${esc(formatRoomCode(appState.joinCodeInput))}"
                  required
                />
              </div>`
              : ''
          }

          <div class="field">
            <label class="field-label" for="input-nickname">
              Your nickname
              <span class="field-hint">Shown inside the room only (max ${MAX_NAME_LEN})</span>
            </label>
            <input
              id="input-nickname"
              class="input"
              type="text"
              maxlength="${MAX_NAME_LEN}"
              autocomplete="nickname"
              placeholder="e.g. Alex"
              value="${esc(appState.profile.name)}"
              required
            />
          </div>

          <div class="field">
            <span class="field-label">Badge color</span>
            <div class="color-swatches">${swatchButtons}</div>
          </div>

          ${appState.entryError ? `<p class="text-error" role="alert" style="margin:0;">${esc(appState.entryError)}</p>` : ''}

          <button type="submit" class="btn btn-primary btn-full" id="btn-entry-submit" ${appState.busy ? 'disabled' : ''}>
            ${appState.busy ? (isJoin ? 'Joining room…' : 'Creating room…') : isJoin ? 'Join Room' : 'Create Room & Get Link'}
          </button>
        </form>
      </section>

      <section class="how-strip" aria-label="How Pick'Em works">
        <div class="how-step">
          <div class="how-num">01</div>
          <div class="how-title">Build any slate</div>
          <p class="how-copy">Add as many games as you like — tag each row (<strong>NBA</strong>, <strong>MLB</strong>, etc.) with two opponents.</p>
        </div>
        <div class="how-step">
          <div class="how-num">02</div>
          <div class="how-title">Sealed secret picks</div>
          <p class="how-copy">Everyone picks winner + whole-number margin. <strong>Nobody</strong> — not even the host — sees others’ picks early.</p>
        </div>
        <div class="how-step">
          <div class="how-num">03</div>
          <div class="how-title">Score &amp; share photo</div>
          <p class="how-copy">Enter real results to rank by <strong>correct winners</strong>, broken by <strong>total margin distance</strong>, then save a PNG card.</p>
        </div>
      </section>
    </div>
  `;

  stage.querySelector('#tab-create').addEventListener('click', () => {
    appState.landingTab = 'create';
    appState.entryError = '';
    renderLanding(stage);
  });
  stage.querySelector('#tab-join').addEventListener('click', () => {
    appState.landingTab = 'join';
    appState.entryError = '';
    renderLanding(stage);
    const inp = stage.querySelector('#input-room-code');
    if (inp && !appState.joinCodeInput) inp.focus();
  });

  const bannerBtn = stage.querySelector('#btn-banner-setup');
  if (bannerBtn) bannerBtn.addEventListener('click', openFirebaseSetupModal);

  const nickInput = stage.querySelector('#input-nickname');
  nickInput.addEventListener('input', (e) => {
    appState.profile.name = e.target.value;
    const sel = stage.querySelector('.swatch.is-selected');
    if (sel) sel.textContent = getInitials(e.target.value || 'You');
  });

  const codeInput = stage.querySelector('#input-room-code');
  if (codeInput) {
    codeInput.addEventListener('input', (e) => {
      const norm = normalizeRoomCode(e.target.value);
      appState.joinCodeInput = norm;
      e.target.value = formatRoomCode(norm);
    });
  }

  stage.querySelectorAll('.swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.profile.colorIndex = Number(btn.dataset.colorIdx);
      saveProfile();
      stage.querySelectorAll('.swatch').forEach((other) => {
        const active = other === btn;
        other.classList.toggle('is-selected', active);
        other.setAttribute('aria-pressed', String(active));
        other.textContent = active ? getInitials(nickInput.value || 'You') : '';
      });
    });
  });

  stage.querySelector('#entry-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (appState.busy) return;
    const nick = sanitizeName(nickInput.value);
    if (!nick) {
      appState.entryError = 'Pick a nickname so your friends know who you are.';
      renderLanding(stage);
      stage.querySelector('#input-nickname').focus();
      return;
    }
    appState.profile.name = nick;
    saveProfile();

    if (appState.landingTab === 'join') {
      const code = normalizeRoomCode(appState.joinCodeInput);
      if (!isValidRoomCode(code)) {
        appState.entryError = 'Enter a valid 6-character room code (no 0, 1, I, L, or O).';
        renderLanding(stage);
        stage.querySelector('#input-room-code').focus();
        return;
      }
      appState.busy = true;
      appState.entryError = '';
      renderLanding(stage);
      try {
        const res = await appState.transport.joinRoom({ code, name: nick, colorIndex: appState.profile.colorIndex });
        appState.busy = false;
        enterRoomSubscription(res.code);
      } catch (err) {
        appState.busy = false;
        appState.entryError = err.message || 'Could not join room.';
        renderLanding(stage);
      }
      return;
    }

    appState.busy = true;
    appState.entryError = '';
    renderLanding(stage);
    try {
      const res = await appState.transport.createRoom({ name: nick, colorIndex: appState.profile.colorIndex });
      appState.busy = false;
      enterRoomSubscription(res.code);
    } catch (err) {
      appState.busy = false;
      appState.entryError = err.message || 'Could not create room.';
      renderLanding(stage);
    }
  });
}

/* ==========================================================================
   2. Lobby Screen (Matchup Slate Builder + Roster)
   ========================================================================== */

function renderRosterItems(members, meta, host) {
  return members
    .map((m) => {
      const mIsHost = m.uid === meta.hostUid;
      const mIsMe = m.uid === appState.uid;
      return `
        <li class="roster-item">
          <div class="roster-person">
            ${renderAvatar(m.name, m.colorIndex)}
            <div style="min-width:0;">
              <div class="roster-name">${esc(m.name)}</div>
              <div class="row-gap" style="gap:5px;">
                ${mIsHost ? '<span class="badge badge-gold">Host</span>' : ''}
                ${mIsMe ? '<span class="badge badge-neutral">You</span>' : ''}
                ${m.isBot ? '<span class="badge badge-slate">Demo</span>' : ''}
              </div>
            </div>
          </div>
          ${
            host && !mIsMe
              ? `<div class="row-gap" style="gap:4px;">
                  ${!m.isBot ? `<button type="button" class="btn btn-ghost btn-xs" data-make-host="${esc(m.uid)}">Make host</button>` : ''}
                  <button type="button" class="btn btn-ghost btn-xs" data-kick="${esc(m.uid)}">Remove</button>
                </div>`
              : ''
          }
        </li>
      `;
    })
    .join('');
}

function renderLobby(stage, snap) {
  const host = isHost(snap);
  const meta = snap.meta;
  const members = getSortedMembers(snap.members);
  const roundNum = (meta.roundCount || 0) + 1;
  const showBotsBar = appState.transport && appState.transport.supportsBots;
  const completedRounds = getCompletedRounds(snap);
  const inviteUrl = getRoomInviteUrl(meta.code);

  // If host is actively typing inside the slate builder, surgically update ONLY the roster!
  const activeEl = document.activeElement;
  const typingInSlate =
    host &&
    appState.lastViewKey === `lobby:${meta.code}:${host}:${roundNum}` &&
    activeEl &&
    stage.querySelector('#slate-card') &&
    stage.querySelector('#slate-card').contains(activeEl);

  if (typingInSlate) {
    const rosterEl = stage.querySelector('#lobby-roster-list');
    const countEl = stage.querySelector('#lobby-player-count');
    if (rosterEl) {
      rosterEl.innerHTML = renderRosterItems(members, meta, host);
      bindRosterHostActions(stage, snap);
    }
    if (countEl) countEl.textContent = String(members.length);
    return;
  }

  appState.lastViewKey = `lobby:${meta.code}:${host}:${roundNum}`;

  const draftCheck = validateSlateGames(appState.draftGames);

  const hostSlateHtml = `
    <div class="field">
      <label class="field-label" for="input-round-title">
        Round label <span class="field-hint">Optional (e.g. Friday Night Slate)</span>
      </label>
      <input
        id="input-round-title"
        class="input"
        type="text"
        maxlength="${MAX_TITLE_LEN}"
        placeholder="e.g. NBA &amp; MLB Night"
        value="${esc(appState.draftTitle)}"
      />
    </div>

    <div class="stack-sm">
      <div class="row-between">
        <span class="field-label">Matchups (${appState.draftGames.length}/${MAX_GAMES_PER_ROUND})</span>
        <div class="row-gap">
          <button type="button" class="btn btn-ghost btn-xs" id="btn-load-sample">
            ${ICONS.spark} Load sample
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-xs"
            id="btn-add-game"
            ${appState.draftGames.length >= MAX_GAMES_PER_ROUND ? 'disabled' : ''}
          >
            ${ICONS.plus} Add game
          </button>
        </div>
      </div>

      <div class="quick-tag-bar" aria-label="Quick sport tags">
        <span class="field-hint">Quick tags:</span>
        ${QUICK_TAGS.map((t) => `<button type="button" class="quick-pill" data-quick-tag="${esc(t)}">${esc(t)}</button>`).join('')}
      </div>

      <div class="slate-builder-list" id="slate-builder-list">
        ${appState.draftGames
          .map(
            (g, i) => `
            <div class="slate-row" data-game-idx="${i}">
              <input
                type="text"
                class="input input-tag"
                maxlength="${MAX_TAG_LEN}"
                placeholder="Tag (NBA)"
                aria-label="Game ${i + 1} tag"
                data-field="tag"
                data-idx="${i}"
                value="${esc(g.tag)}"
              />
              <input
                type="text"
                class="input input-team-a"
                maxlength="${MAX_TEAM_LEN}"
                placeholder="Team A (SAS)"
                aria-label="Game ${i + 1} first opponent"
                data-field="teamA"
                data-idx="${i}"
                value="${esc(g.teamA)}"
              />
              <span class="vs-label" aria-hidden="true">vs</span>
              <input
                type="text"
                class="input input-team-b"
                maxlength="${MAX_TEAM_LEN}"
                placeholder="Team B (OKC)"
                aria-label="Game ${i + 1} second opponent"
                data-field="teamB"
                data-idx="${i}"
                value="${esc(g.teamB)}"
              />
              <button
                type="button"
                class="icon-btn btn-remove-game"
                data-remove-idx="${i}"
                aria-label="Remove game ${i + 1}"
                ${appState.draftGames.length <= 1 ? 'disabled' : ''}
              >${ICONS.x}</button>
            </div>`
          )
          .join('')}
      </div>
    </div>

    <div class="field">
      <span class="field-label">
        When results are published
        <span class="field-hint">Shown clearly to players while picking</span>
      </span>
      <div class="choice-grid" role="radiogroup" aria-label="Show or hide picks on results">
        <button
          type="button"
          class="choice-card ${appState.draftRevealPicks ? 'is-selected' : ''}"
          id="opt-reveal-yes"
          role="radio"
          aria-checked="${appState.draftRevealPicks}"
        >
          <span class="choice-card-title">${ICONS.eye} Show everyone’s picks</span>
          <span class="choice-card-copy">Display compact picks like <strong>SAS(2), NYK(7)</strong> next to each player’s rank.</span>
        </button>
        <button
          type="button"
          class="choice-card ${!appState.draftRevealPicks ? 'is-selected' : ''}"
          id="opt-reveal-no"
          role="radio"
          aria-checked="${!appState.draftRevealPicks}"
        >
          <span class="choice-card-title">${ICONS.eyeOff} Keep picks hidden</span>
          <span class="choice-card-copy">Show only ranks, correct count, and margin distance — individual picks stay private.</span>
        </button>
      </div>
    </div>

    <div class="subtle-banner tone-primary">
      <div>
        <strong>How scoring works:</strong> Most correct winners ranks first. Ties break by the
        <strong>smallest total margin distance</strong> across all games (signed margin: e.g., picking OKC +3 when SAS wins by 5 is 8 pts off).
      </div>
    </div>

    <div class="row-between">
      <span class="text-muted" id="lobby-slate-hint">
        ${
          draftCheck.valid
            ? members.length <= 1
              ? `${draftCheck.gamesList.length} matchup${draftCheck.gamesList.length === 1 ? '' : 's'} ready — open now and friends can join anytime before you lock.`
              : `${draftCheck.gamesList.length} matchup${draftCheck.gamesList.length === 1 ? '' : 's'} ready — players can join & edit picks until you lock.`
            : esc(draftCheck.error)
        }
      </span>
      <button type="button" class="btn btn-primary" id="btn-start-round" ${draftCheck.valid ? '' : 'disabled'}>
        Open Secret Picks →
      </button>
    </div>
  `;

  const remoteDraftGames = Array.isArray(meta.draftGames)
    ? meta.draftGames
    : meta.draftGames
      ? Object.values(meta.draftGames)
      : [];
  const visibleGuestGames = remoteDraftGames.filter((g) => g && (g.teamA || g.teamB));
  const guestDraftReveal = meta.draftRevealPicks !== false;

  const guestSlateHtml = `
    <div class="subtle-banner">
      <div>
        <strong>Waiting for the host to finalize the matchups.</strong>
        ${meta.draftTitle ? `<div style="margin-top:4px;color:var(--ink-1);font-weight:700;">${esc(meta.draftTitle)}</div>` : ''}
      </div>
    </div>
    <div class="policy-strip ${guestDraftReveal ? 'is-reveal' : 'is-hidden'}">
      ${guestDraftReveal ? ICONS.eye : ICONS.eyeOff}
      <div>
        ${
          guestDraftReveal
            ? '<strong>On results:</strong> Everyone’s picks will be shown (e.g. <strong>SAS(2), NYK(7)</strong>).'
            : '<strong>On results:</strong> Individual picks stay hidden — only ranks &amp; scores will be shown.'
        }
      </div>
    </div>
    ${
      visibleGuestGames.length > 0
        ? `<div class="guest-slate-list">
            ${visibleGuestGames
              .map(
                (g) => `
                <div class="guest-slate-row">
                  <span class="sport-tag">${esc(g.tag || 'GAME')}</span>
                  <span>${esc(g.teamA || 'TBD')} <span class="text-muted">vs</span> ${esc(g.teamB || 'TBD')}</span>
                </div>`
              )
              .join('')}
          </div>`
        : '<p class="text-muted" style="margin:0;">Matchups will appear here as soon as the host types them…</p>'
    }
  `;

  stage.innerHTML = `
    <div class="view-stack">
      <section class="card card-padded">
        <div class="share-strip">
          <div>
            <span class="section-label">Room code ${meta.locked ? '· Locked' : ''}</span>
            <h1 class="code-digits" id="lobby-room-code">${esc(formatRoomCode(meta.code))}</h1>
          </div>
          <div class="share-actions">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-link">${ICONS.share} Copy Invite Link</button>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-copy-code">${ICONS.copy} Copy Code</button>
            ${
              host
                ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-lock">
                    ${meta.locked ? ICONS.lock : ICONS.unlock} ${meta.locked ? 'Unlock' : 'Lock room'}
                  </button>`
                : ''
            }
          </div>
        </div>
      </section>

      <section class="card card-padded stack-md" id="slate-card" aria-label="Round matchups">
        <div class="card-header-row">
          <div>
            <span class="section-label">Round ${roundNum} Setup</span>
            <h2 class="card-title">${host ? 'Set up games to predict' : 'Upcoming matchups'}</h2>
          </div>
          <span class="badge badge-primary">${ICONS.lock} Secret picks</span>
        </div>
        ${host ? hostSlateHtml : guestSlateHtml}
      </section>

      <section class="card card-padded stack-md" aria-label="Players in room">
        <div class="card-header-row">
          <h2 class="card-title">Players <span class="badge badge-neutral tabular" id="lobby-player-count" style="margin-left:4px;">${members.length}</span></h2>
          ${showBotsBar ? '<button type="button" class="btn btn-ghost btn-sm" id="btn-open-friend-tab">Open Friend Tab ↗</button>' : ''}
        </div>
        <ul class="roster-list" id="lobby-roster-list">${renderRosterItems(members, meta, host)}</ul>
        ${
          showBotsBar && host
            ? `<div class="demo-strip">
                <span>Testing solo? Add simulated friends who submit secret picks on command.</span>
                <button type="button" class="btn btn-secondary btn-xs" id="btn-add-bot">${ICONS.plus} Add Demo Friend</button>
              </div>`
            : ''
        }
      </section>

      ${completedRounds.length > 0 ? renderHistoryCard(snap, completedRounds) : ''}

      <div class="row-between" style="padding:2px 4px;">
        <button type="button" class="btn btn-ghost btn-sm" id="btn-lobby-leave">Leave room</button>
        ${host ? '<button type="button" class="btn btn-danger-soft btn-sm" id="btn-close-room">Close &amp; delete room</button>' : ''}
      </div>
    </div>
  `;

  stage.querySelector('#btn-copy-link').addEventListener('click', async () => {
    const ok = await copyToClipboard(inviteUrl);
    showToast(ok ? 'Invite link copied!' : 'Copy failed.', ok ? 'success' : 'error');
  });
  stage.querySelector('#btn-copy-code').addEventListener('click', async () => {
    const ok = await copyToClipboard(meta.code);
    showToast(ok ? `Code ${formatRoomCode(meta.code)} copied!` : 'Copy failed.', ok ? 'success' : 'error');
  });
  const openTabBtn = stage.querySelector('#btn-open-friend-tab');
  if (openTabBtn) openTabBtn.addEventListener('click', () => window.open(inviteUrl, '_blank', 'noopener'));
  stage.querySelector('#btn-lobby-leave').addEventListener('click', handleLeaveRoom);

  if (host) {
    const scheduleSync = () => {
      clearTimeout(appState.draftSyncTimer);
      appState.draftSyncTimer = setTimeout(() => {
        if (appState.roomCode === meta.code) {
          appState.transport
            .updateDraftSlate(meta.code, {
              draftTitle: appState.draftTitle,
              draftGames: appState.draftGames,
              draftRevealPicks: appState.draftRevealPicks,
            })
            .catch(() => {});
        }
      }, 320);
    };

    const refreshStartValidation = () => {
      const check = validateSlateGames(appState.draftGames);
      const startBtn = stage.querySelector('#btn-start-round');
      const hintEl = stage.querySelector('#lobby-slate-hint');
      const currentMembers = Object.keys((appState.snapshot && appState.snapshot.members) || {}).length;
      if (startBtn) startBtn.disabled = !check.valid;
      if (hintEl) {
        hintEl.textContent = check.valid
          ? currentMembers <= 1
            ? `${check.gamesList.length} matchup${check.gamesList.length === 1 ? '' : 's'} ready — open now and friends can join anytime before you lock.`
            : `${check.gamesList.length} matchup${check.gamesList.length === 1 ? '' : 's'} ready — players can join & edit picks until you lock.`
          : check.error;
      }
    };

    const setRevealChoice = (val) => {
      appState.draftRevealPicks = Boolean(val);
      const yesBtn = stage.querySelector('#opt-reveal-yes');
      const noBtn = stage.querySelector('#opt-reveal-no');
      if (yesBtn) {
        yesBtn.classList.toggle('is-selected', appState.draftRevealPicks);
        yesBtn.setAttribute('aria-checked', String(appState.draftRevealPicks));
      }
      if (noBtn) {
        noBtn.classList.toggle('is-selected', !appState.draftRevealPicks);
        noBtn.setAttribute('aria-checked', String(!appState.draftRevealPicks));
      }
      appState.transport
        .updateDraftSlate(meta.code, {
          draftTitle: appState.draftTitle,
          draftGames: appState.draftGames,
          draftRevealPicks: appState.draftRevealPicks,
        })
        .catch(() => {});
    };

    stage.querySelector('#opt-reveal-yes').addEventListener('click', () => setRevealChoice(true));
    stage.querySelector('#opt-reveal-no').addEventListener('click', () => setRevealChoice(false));

    stage.querySelector('#btn-toggle-lock').addEventListener('click', async () => {
      try {
        await appState.transport.setRoomLocked(meta.code, !meta.locked);
        showToast(!meta.locked ? 'Room locked to current players.' : 'Room unlocked.');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    const titleInput = stage.querySelector('#input-round-title');
    titleInput.addEventListener('input', (e) => {
      appState.draftTitle = e.target.value;
      scheduleSync();
    });

    stage.querySelectorAll('#slate-builder-list input').forEach((inp) => {
      inp.addEventListener('focus', () => {
        appState.lastFocusedTagIdx = Number(inp.dataset.idx);
      });
      inp.addEventListener('input', (e) => {
        const idx = Number(inp.dataset.idx);
        const field = inp.dataset.field;
        if (appState.draftGames[idx]) {
          appState.draftGames[idx][field] = e.target.value;
        }
        refreshStartValidation();
        scheduleSync();
      });
    });

    stage.querySelectorAll('[data-quick-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tag = btn.dataset.quickTag;
        let idx = appState.lastFocusedTagIdx;
        if (idx < 0 || idx >= appState.draftGames.length) idx = appState.draftGames.length - 1;
        appState.draftGames[idx].tag = tag;
        const tagInput = stage.querySelector(`input[data-field="tag"][data-idx="${idx}"]`);
        if (tagInput) tagInput.value = tag;
        scheduleSync();
      });
    });

    stage.querySelector('#btn-add-game').addEventListener('click', () => {
      if (appState.draftGames.length >= MAX_GAMES_PER_ROUND) return;
      const prevTag =
        appState.draftGames.length > 0 ? appState.draftGames[appState.draftGames.length - 1].tag : 'NBA';
      appState.draftGames.push({ tag: prevTag || 'NBA', teamA: '', teamB: '' });
      appState.lastFocusedTagIdx = appState.draftGames.length - 1;
      appState.lastViewKey = null;
      scheduleSync();
      renderLobby(stage, appState.snapshot);
      const nextTeamA = stage.querySelector(`input[data-field="teamA"][data-idx="${appState.draftGames.length - 1}"]`);
      if (nextTeamA) nextTeamA.focus();
    });

    stage.querySelectorAll('[data-remove-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (appState.draftGames.length <= 1) return;
        const idx = Number(btn.dataset.removeIdx);
        appState.draftGames.splice(idx, 1);
        appState.lastFocusedTagIdx = Math.min(appState.lastFocusedTagIdx, appState.draftGames.length - 1);
        appState.lastViewKey = null;
        scheduleSync();
        renderLobby(stage, appState.snapshot);
      });
    });

    stage.querySelector('#btn-load-sample').addEventListener('click', () => {
      const sample = SAMPLE_SLATES[appState.sampleIdx % SAMPLE_SLATES.length];
      appState.sampleIdx += 1;
      appState.draftTitle = sample.title;
      appState.draftGames = sample.games.map((g) => ({ ...g }));
      appState.lastViewKey = null;
      appState.transport
        .updateDraftSlate(meta.code, {
          draftTitle: appState.draftTitle,
          draftGames: appState.draftGames,
        })
        .catch(() => {});
      renderLobby(stage, appState.snapshot);
    });

    stage.querySelector('#btn-start-round').addEventListener('click', async () => {
      const check = validateSlateGames(appState.draftGames);
      if (!check.valid) {
        showToast(check.error, 'error');
        return;
      }
      const btn = stage.querySelector('#btn-start-round');
      btn.disabled = true;
      try {
        clearTimeout(appState.draftSyncTimer);
        await appState.transport.startRound(meta.code, {
          title: appState.draftTitle,
          games: appState.draftGames,
          revealPicks: appState.draftRevealPicks,
        });
        // Reset host local draft for the subsequent round cleanly
        appState.draftTitle = '';
        appState.draftGames = [
          { tag: check.gamesList[0].tag || 'NBA', teamA: '', teamB: '' },
          { tag: check.gamesList[0].tag || 'NBA', teamA: '', teamB: '' },
        ];
      } catch (err) {
        btn.disabled = false;
        showToast(err.message || 'Could not start round.', 'error');
      }
    });

    const addBotBtn = stage.querySelector('#btn-add-bot');
    if (addBotBtn) {
      addBotBtn.addEventListener('click', () =>
        appState.transport.addDemoBot(meta.code).catch((err) => showToast(err.message, 'error'))
      );
    }

    bindRosterHostActions(stage, snap);

    stage.querySelector('#btn-close-room').addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Close & delete this room?',
        message: 'All players will be disconnected and every matchup and pick will be permanently deleted.',
        confirmLabel: 'Delete room',
        danger: true,
      });
      if (!ok) return;
      try {
        await appState.transport.closeRoom(meta.code);
        exitRoomLocalState(true);
        showToast('Room deleted.', 'success');
        render();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  bindHistoryActions(stage, snap);
}

function bindRosterHostActions(stage, snap) {
  const meta = snap.meta;
  stage.querySelectorAll('[data-kick]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetUid = btn.dataset.kick;
      const member = snap.members[targetUid];
      if (!member) return;
      const ok = await confirmDialog({
        title: `Remove ${member.name}?`,
        message: member.isBot
          ? `Remove demo player ${member.name}?`
          : `${member.name} will be removed from the room.`,
        confirmLabel: 'Remove',
        danger: true,
      });
      if (!ok) return;
      try {
        await appState.transport.kickMember(meta.code, targetUid);
        showToast(`Removed ${member.name}.`);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  stage.querySelectorAll('[data-make-host]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetUid = btn.dataset.makeHost;
      const member = snap.members[targetUid];
      if (!member) return;
      const ok = await confirmDialog({
        title: `Pass host to ${member.name}?`,
        message: `${member.name} will set up matchups, lock picks, and enter final results.`,
        confirmLabel: 'Pass host',
      });
      if (!ok) return;
      try {
        await appState.transport.transferHost(meta.code, targetUid);
        showToast(`${member.name} is now host.`);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

/* ==========================================================================
   3. Predicting Screen (Secret Winner + Whole-Number Margin)
   ========================================================================== */

function renderStepper(activePhase) {
  const step1 = activePhase === 'predicting' ? 'is-active' : 'is-done';
  const step2 = activePhase === 'scoring' ? 'is-active' : activePhase === 'results' ? 'is-done' : '';
  const step3 = activePhase === 'results' ? 'is-active' : '';
  return `
    <div class="phase-stepper" aria-label="Round progress">
      <span class="step-pill ${step1}">1. Secret Picks</span>
      <span class="step-pill ${step2}">2. Real Results</span>
      <span class="step-pill ${step3}">3. Standings</span>
    </div>
  `;
}

function renderStatusChips(activePlayers, submittedMap) {
  return activePlayers
    .map((p) => {
      const done = Boolean(submittedMap[p.uid]);
      return `<span class="status-chip ${done ? 'is-done' : ''}">${done ? ICONS.check : '<span aria-hidden="true">·</span>'} ${esc(p.name)}</span>`;
    })
    .join('');
}

function renderPredicting(stage, snap) {
  const round = getCurrentRound(snap);
  if (!round) {
    renderLobby(stage, snap);
    return;
  }

  const host = isHost(snap);
  const meta = snap.meta;
  const games = getOrderedGames(round);
  const revealPicks = round.revealPicks !== false;
  const submittedMap = (snap.submitted && snap.submitted[round.id]) || {};
  const myStoredPicks =
    (snap.picks && snap.picks[round.id] && snap.picks[round.id][appState.uid]) || null;
  // Any current room member (including players joining asynchronously after topic creation!) can predict & edit until lock
  const iAmActive = Boolean(snap.members && snap.members[appState.uid]);
  const iSubmitted = Boolean(submittedMap[appState.uid]);
  const showBotsBar = appState.transport && appState.transport.supportsBots;
  const inviteUrl = getRoomInviteUrl(meta.code);

  // Merge live room members + anyone who already submitted so mid-round joiners appear immediately
  const mergedPlayersMap = {};
  Object.values(snap.members || {}).forEach((m) => {
    if (m && m.uid) mergedPlayersMap[m.uid] = m;
  });
  Object.keys(submittedMap).forEach((uid) => {
    if (!mergedPlayersMap[uid] && round.playerSnapshots && round.playerSnapshots[uid]) {
      mergedPlayersMap[uid] = round.playerSnapshots[uid];
    }
  });
  const activePlayers = Object.values(mergedPlayersMap).sort(
    (a, b) => (a.joinedAt || 0) - (b.joinedAt || 0) || a.name.localeCompare(b.name)
  );
  const doneCount = activePlayers.filter((p) => Boolean(submittedMap[p.uid])).length;
  const totalCount = activePlayers.length;
  const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  const hasPendingBots =
    showBotsBar &&
    Object.values(snap.members || {}).some((m) => m.isBot && !submittedMap[m.uid]);

  // Surgical readiness & join-lock update so live joins/submissions NEVER interrupt active picking/typing!
  const modeKey = `predicting:${round.id}:${host}:${iAmActive}:${iSubmitted && !appState.editingSubmitted}`;
  if (appState.lastViewKey === modeKey && stage.querySelector('#readiness-section')) {
    const countEl = stage.querySelector('#readiness-count');
    const fillEl = stage.querySelector('#readiness-fill');
    const chipsEl = stage.querySelector('#readiness-chips');
    const lockBtn = stage.querySelector('#btn-lock-picks');
    const simBtn = stage.querySelector('#btn-sim-bots');
    const joinLockBtn = stage.querySelector('#btn-predict-toggle-lock');
    const joinBadge = stage.querySelector('#predict-join-badge');
    if (countEl) countEl.textContent = `${doneCount} / ${totalCount} submitted`;
    if (fillEl) fillEl.style.width = `${pct}%`;
    if (chipsEl) chipsEl.innerHTML = renderStatusChips(activePlayers, submittedMap);
    if (lockBtn) lockBtn.disabled = doneCount === 0;
    if (simBtn) simBtn.hidden = !hasPendingBots;
    if (joinLockBtn) {
      joinLockBtn.innerHTML = `${meta.locked ? ICONS.unlock : ICONS.lock} ${meta.locked ? 'Allow new joins' : 'Close to new joins'}`;
    }
    if (joinBadge) {
      joinBadge.className = `badge ${meta.locked ? 'badge-gold' : 'badge-primary'}`;
      joinBadge.textContent = meta.locked ? 'Closed to new players' : 'Open to join';
    }
    return;
  }
  appState.lastViewKey = modeKey;

  const showingForm = iAmActive && (!iSubmitted || appState.editingSubmitted);
  if (showingForm && iSubmitted && myStoredPicks && Object.keys(appState.draftPicks).length === 0) {
    appState.draftPicks = JSON.parse(JSON.stringify(myStoredPicks));
  }

  let bodyHtml = '';
  if (!iAmActive) {
    bodyHtml = `
      <section class="card card-padded stack-sm">
        <h2 class="card-title">Spectating this round</h2>
        <p class="text-muted" style="margin:0;">You joined after Round ${round.number} opened. You’ll automatically join in the next round.</p>
      </section>
    `;
  } else if (showingForm) {
    const completeCount = games.filter((g) => {
      const p = appState.draftPicks[g.id];
      return p && (p.winner === 'A' || p.winner === 'B') && isValidMargin(p.margin, false);
    }).length;
    const allComplete = completeCount === games.length && games.length > 0;

    const matchCardsHtml = games
      .map((g, idx) => {
        const p = appState.draftPicks[g.id] || {};
        const winA = p.winner === 'A';
        const winB = p.winner === 'B';
        const hasMargin = isValidMargin(p.margin, false);
        const isDone = (winA || winB) && hasMargin;
        const summary = isDone
          ? `${winA ? g.teamA : g.teamB} by ${p.margin}`
          : winA || winB
            ? `${winA ? g.teamA : g.teamB} · enter margin`
            : 'Pick winner & margin';

        return `
          <article class="match-card ${isDone ? 'is-complete' : ''}" data-match-card="${esc(g.id)}">
            <div class="match-card-top">
              <div class="row-gap">
                <span class="sport-tag">${esc(g.tag)}</span>
                <span class="section-label">Game ${idx + 1}</span>
              </div>
              <span class="match-pick-summary ${isDone ? 'is-set' : ''}" data-pick-summary="${esc(g.id)}">
                ${esc(summary)}
              </span>
            </div>

            <div class="team-picker" role="group" aria-label="Pick winner for ${esc(g.teamA)} vs ${esc(g.teamB)}">
              <button
                type="button"
                class="team-btn ${winA ? 'is-selected' : ''}"
                data-pick-game="${esc(g.id)}"
                data-pick-winner="A"
                aria-pressed="${winA}"
              >${esc(g.teamA)}</button>
              <span class="vs-label" aria-hidden="true">vs</span>
              <button
                type="button"
                class="team-btn ${winB ? 'is-selected' : ''}"
                data-pick-game="${esc(g.id)}"
                data-pick-winner="B"
                aria-pressed="${winB}"
              >${esc(g.teamB)}</button>
            </div>

            <div class="margin-row">
              <div class="margin-stepper">
                <span class="margin-label">Win by</span>
                <button type="button" class="step-btn" data-step-game="${esc(g.id)}" data-step="-1" aria-label="Decrease margin">−</button>
                <input
                  type="text"
                  inputmode="numeric"
                  pattern="[0-9]*"
                  maxlength="3"
                  class="margin-input"
                  placeholder="—"
                  aria-label="Winning margin for ${esc(g.teamA)} vs ${esc(g.teamB)}"
                  data-margin-game="${esc(g.id)}"
                  value="${hasMargin ? esc(p.margin) : ''}"
                />
                <button type="button" class="step-btn" data-step-game="${esc(g.id)}" data-step="1" aria-label="Increase margin">+</button>
              </div>
              <div class="margin-presets" aria-label="Quick margins">
                ${QUICK_MARGINS.map(
                  (m) => `
                  <button
                    type="button"
                    class="preset-btn ${hasMargin && p.margin === m ? 'is-active' : ''}"
                    data-preset-game="${esc(g.id)}"
                    data-preset-val="${m}"
                  >+${m}</button>`
                ).join('')}
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    bodyHtml = `
      <div class="match-list">${matchCardsHtml}</div>
      <div class="submit-dock">
        <span class="text-muted tabular" id="picks-progress-text" style="font-weight:600;color:var(--ink-2);">
          ${allComplete ? `All ${games.length} game${games.length === 1 ? '' : 's'} ready to seal` : `Completed ${completeCount} of ${games.length} games`}
        </span>
        <div class="row-gap">
          ${iSubmitted && appState.editingSubmitted ? '<button type="button" class="btn btn-ghost btn-sm" id="btn-cancel-edit">Cancel</button>' : ''}
          <button type="button" class="btn btn-primary" id="btn-submit-picks" ${allComplete ? '' : 'disabled'}>
            ${iSubmitted ? 'Save Updated Picks' : 'Submit Secret Picks'}
          </button>
        </div>
      </div>
    `;
  } else {
    const recapHtml = games
      .map((g) => {
        const p = (myStoredPicks && myStoredPicks[g.id]) || appState.draftPicks[g.id];
        return `<span class="recap-chip"><span class="sport-tag">${esc(g.tag)}</span> ${esc(g.teamA)} vs ${esc(g.teamB)}: <strong>${esc(formatCompactPick(g, p))}</strong></span>`;
      })
      .join('');

    bodyHtml = `
      <section class="card card-padded stack-md">
        <div class="row-between">
          <div>
            <span class="badge badge-primary">${ICONS.check} Sealed</span>
            <h2 class="card-title" style="margin-top:8px;">Your secret picks are in!</h2>
            <p class="text-muted" style="margin:4px 0 0;">
              You can edit your picks anytime until the host locks predictions.
              ${
                revealPicks
                  ? 'After final results are published, everyone’s picks will be shown.'
                  : 'Even after results are published, individual picks stay hidden.'
              }
            </p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-edit-picks">Edit my picks</button>
        </div>
        <div>
          <span class="section-label">Your picks (only visible to you)</span>
          <div class="recap-grid">${recapHtml}</div>
        </div>
      </section>
    `;
  }

  stage.innerHTML = `
    <div class="view-stack">
      <section class="card card-padded stack-md">
        <div class="row-between">
          <span class="section-label">Round ${round.number}${round.title ? ` · ${esc(round.title)}` : ''}</span>
          ${renderStepper('predicting')}
        </div>

        <h1 class="card-title" style="font-size:clamp(1.45rem,4vw,1.9rem);">Submit your secret predictions</h1>

        <div class="predict-invite-bar">
          <div class="predict-invite-code">
            <span class="section-label">Room</span>
            <strong>${esc(formatRoomCode(meta.code))}</strong>
            <span class="badge ${meta.locked ? 'badge-gold' : 'badge-primary'}" id="predict-join-badge">
              ${meta.locked ? 'Closed to new players' : 'Open to join'}
            </span>
          </div>
          <div class="row-gap" style="gap:6px;">
            <button type="button" class="btn btn-secondary btn-xs" id="btn-predict-copy-link">${ICONS.share} Invite link</button>
            <button type="button" class="btn btn-ghost btn-xs" id="btn-predict-copy-code">${ICONS.copy} Code</button>
            ${showBotsBar ? '<button type="button" class="btn btn-ghost btn-xs" id="btn-predict-friend-tab">Friend Tab ↗</button>' : ''}
            ${
              host
                ? `<button type="button" class="btn btn-ghost btn-xs" id="btn-predict-toggle-lock">
                    ${meta.locked ? ICONS.unlock : ICONS.lock} ${meta.locked ? 'Allow new joins' : 'Close to new joins'}
                  </button>`
                : ''
            }
          </div>
        </div>

        <div class="policy-strip ${revealPicks ? 'is-reveal' : 'is-hidden'}" id="predict-reveal-policy">
          ${revealPicks ? ICONS.eye : ICONS.eyeOff}
          <div>
            <strong>${revealPicks ? 'Picks shown on results:' : 'Picks hidden on results:'}</strong>
            ${
              revealPicks
                ? 'Everyone’s predictions stay sealed while picking, then appear next to each rank (e.g. <strong>SAS(2), NYK(7)</strong>) once final scores are published.'
                : 'Everyone’s predictions stay private — even after results are published, only ranks, correct count, and margin distance are shown.'
            }
          </div>
        </div>

        <div class="stack-sm" id="readiness-section">
          <div class="row-between">
            <span class="section-label" id="readiness-count">${doneCount} / ${totalCount} submitted</span>
            <div class="row-gap">
              ${host && showBotsBar ? '<button type="button" class="btn btn-ghost btn-xs" id="btn-predict-add-bot">+ Demo Friend</button>' : ''}
              ${host && showBotsBar ? `<button type="button" class="btn btn-secondary btn-xs" id="btn-sim-bots" ${hasPendingBots ? '' : 'hidden'}>Simulate demo picks</button>` : ''}
              ${
                host
                  ? `<button type="button" class="btn btn-primary btn-xs" id="btn-lock-picks" ${doneCount === 0 ? 'disabled' : ''}>
                      ${ICONS.lock} Lock Picks &amp; Close Entry →
                    </button>`
                  : ''
              }
            </div>
          </div>
          <div class="readiness-track"><div class="readiness-fill" id="readiness-fill" style="width:${pct}%"></div></div>
          <div class="status-pills" id="readiness-chips">${renderStatusChips(activePlayers, submittedMap)}</div>
        </div>
      </section>

      ${bodyHtml}
    </div>
  `;

  // Invite & room access controls during Predicting
  stage.querySelector('#btn-predict-copy-link').addEventListener('click', async () => {
    const ok = await copyToClipboard(inviteUrl);
    showToast(ok ? 'Invite link copied! Friends can join anytime before lock.' : 'Copy failed.', ok ? 'success' : 'error');
  });
  stage.querySelector('#btn-predict-copy-code').addEventListener('click', async () => {
    const ok = await copyToClipboard(meta.code);
    showToast(ok ? `Code ${formatRoomCode(meta.code)} copied!` : 'Copy failed.', ok ? 'success' : 'error');
  });
  const friendTabBtn = stage.querySelector('#btn-predict-friend-tab');
  if (friendTabBtn) friendTabBtn.addEventListener('click', () => window.open(inviteUrl, '_blank', 'noopener'));

  const toggleJoinLockBtn = stage.querySelector('#btn-predict-toggle-lock');
  if (toggleJoinLockBtn) {
    toggleJoinLockBtn.addEventListener('click', async () => {
      const currentlyLocked = Boolean(appState.snapshot && appState.snapshot.meta && appState.snapshot.meta.locked);
      try {
        await appState.transport.setRoomLocked(meta.code, !currentlyLocked);
        showToast(
          !currentlyLocked
            ? 'Closed to new players — current members can still edit picks until you lock.'
            : 'Room reopened to new players.'
        );
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  const predictAddBotBtn = stage.querySelector('#btn-predict-add-bot');
  if (predictAddBotBtn) {
    predictAddBotBtn.addEventListener('click', () =>
      appState.transport.addDemoBot(meta.code).catch((err) => showToast(err.message, 'error'))
    );
  }

  // Readiness host controls
  const simBtn = stage.querySelector('#btn-sim-bots');
  if (simBtn) {
    simBtn.addEventListener('click', async () => {
      try {
        const count = await appState.transport.submitDemoBots(snap.meta.code, round.id);
        if (count > 0) showToast(`${count} demo friend${count === 1 ? '' : 's'} submitted secret picks!`);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  const lockBtn = stage.querySelector('#btn-lock-picks');
  if (lockBtn) {
    lockBtn.addEventListener('click', async () => {
      const latest = appState.snapshot;
      const latestSub = (latest.submitted && latest.submitted[round.id]) || {};
      const active = Object.values(latest.members || {});
      const waiting = active.filter((p) => !latestSub[p.uid]);
      const msg =
        waiting.length > 0
          ? `Still waiting on: ${waiting.map((p) => p.name).join(', ')}. Locking freezes all predictions (no more edits) and blocks new players from joining while waiting for real results. Picks stay hidden until you publish final scores.`
          : 'Everyone in the room submitted! Locking freezes all predictions (no more edits) and blocks new players from joining while waiting for real results.';
      const ok = await confirmDialog({
        title: 'Lock predictions & close entry?',
        message: msg,
        confirmLabel: 'Lock & close entry',
      });
      if (!ok) return;
      try {
        await appState.transport.lockPicks(snap.meta.code, round.id);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  if (showingForm) {
    const updateCardVisual = (gameId) => {
      const g = games.find((x) => x.id === gameId);
      const p = appState.draftPicks[gameId] || {};
      const winA = p.winner === 'A';
      const winB = p.winner === 'B';
      const hasMargin = isValidMargin(p.margin, false);
      const isDone = (winA || winB) && hasMargin;

      const card = stage.querySelector(`[data-match-card="${CSS.escape(gameId)}"]`);
      if (card) {
        card.classList.toggle('is-complete', isDone);
        card.querySelectorAll('[data-pick-winner]').forEach((b) => {
          const sel = b.dataset.pickWinner === p.winner;
          b.classList.toggle('is-selected', sel);
          b.setAttribute('aria-pressed', String(sel));
        });
        const input = card.querySelector(`[data-margin-game="${CSS.escape(gameId)}"]`);
        if (input && document.activeElement !== input) {
          input.value = hasMargin ? String(p.margin) : '';
        }
        card.querySelectorAll('[data-preset-val]').forEach((b) => {
          b.classList.toggle('is-active', hasMargin && Number(b.dataset.presetVal) === p.margin);
        });
        const sumEl = card.querySelector(`[data-pick-summary="${CSS.escape(gameId)}"]`);
        if (sumEl && g) {
          sumEl.classList.toggle('is-set', isDone);
          sumEl.textContent = isDone
            ? `${winA ? g.teamA : g.teamB} by ${p.margin}`
            : winA || winB
              ? `${winA ? g.teamA : g.teamB} · enter margin`
              : 'Pick winner & margin';
        }
      }

      const done = games.filter((gm) => {
        const entry = appState.draftPicks[gm.id];
        return entry && (entry.winner === 'A' || entry.winner === 'B') && isValidMargin(entry.margin, false);
      }).length;
      const all = done === games.length;
      const progEl = stage.querySelector('#picks-progress-text');
      const submitBtn = stage.querySelector('#btn-submit-picks');
      if (progEl) {
        progEl.textContent = all
          ? `All ${games.length} game${games.length === 1 ? '' : 's'} ready to seal`
          : `Completed ${done} of ${games.length} games`;
      }
      if (submitBtn) submitBtn.disabled = !all || appState.submittingPicks;
    };

    stage.querySelectorAll('[data-pick-winner]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gid = btn.dataset.pickGame;
        if (!appState.draftPicks[gid]) appState.draftPicks[gid] = {};
        appState.draftPicks[gid].winner = btn.dataset.pickWinner;
        updateCardVisual(gid);
      });
    });

    stage.querySelectorAll('[data-step-game]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gid = btn.dataset.stepGame;
        const delta = Number(btn.dataset.step);
        if (!appState.draftPicks[gid]) appState.draftPicks[gid] = {};
        const cur = isValidMargin(appState.draftPicks[gid].margin, false) ? appState.draftPicks[gid].margin : 0;
        const next = Math.max(MIN_MARGIN, Math.min(MAX_MARGIN, cur + delta));
        appState.draftPicks[gid].margin = next;
        updateCardVisual(gid);
      });
    });

    stage.querySelectorAll('[data-preset-game]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gid = btn.dataset.presetGame;
        if (!appState.draftPicks[gid]) appState.draftPicks[gid] = {};
        appState.draftPicks[gid].margin = Number(btn.dataset.presetVal);
        updateCardVisual(gid);
      });
    });

    stage.querySelectorAll('[data-margin-game]').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        const gid = inp.dataset.marginGame;
        const digits = e.target.value.replace(/[^0-9]/g, '').slice(0, 3);
        e.target.value = digits;
        if (!appState.draftPicks[gid]) appState.draftPicks[gid] = {};
        if (!digits) {
          delete appState.draftPicks[gid].margin;
        } else {
          const num = parseInt(digits, 10);
          appState.draftPicks[gid].margin = num >= MIN_MARGIN && num <= MAX_MARGIN ? num : undefined;
        }
        updateCardVisual(gid);
      });
    });

    const cancelBtn = stage.querySelector('#btn-cancel-edit');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        appState.editingSubmitted = false;
        appState.lastViewKey = null;
        render();
      });
    }

    const submitBtn = stage.querySelector('#btn-submit-picks');
    submitBtn.addEventListener('click', async () => {
      if (appState.submittingPicks) return;
      const check = validatePlayerPicks(round, appState.draftPicks);
      if (!check.valid) {
        showToast(check.error, 'error');
        return;
      }
      appState.submittingPicks = true;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Sealing…';
      try {
        await appState.transport.submitPicks(snap.meta.code, round.id, check.picks);
        appState.editingSubmitted = false;
        appState.submittingPicks = false;
        appState.lastViewKey = null;
        showToast('Secret picks sealed!', 'success');
        render();
      } catch (err) {
        appState.submittingPicks = false;
        submitBtn.disabled = false;
        submitBtn.textContent = iSubmitted ? 'Save Updated Picks' : 'Submit Secret Picks';
        showToast(err.message || 'Could not submit picks.', 'error');
      }
    });
  } else if (iAmActive && iSubmitted) {
    const editBtn = stage.querySelector('#btn-edit-picks');
    if (editBtn) {
      editBtn.addEventListener('click', () => {
        appState.draftPicks = myStoredPicks ? JSON.parse(JSON.stringify(myStoredPicks)) : { ...appState.draftPicks };
        appState.editingSubmitted = true;
        appState.lastViewKey = null;
        render();
      });
    }
  }
}

/* ==========================================================================
   4. Scoring Screen (Picks Frozen & Sealed; Host Enters Real Outcomes)
   ========================================================================== */

function buildActualsCardsHtml(games, draftActuals) {
  return games
    .map((g, idx) => {
      const a = (draftActuals && draftActuals[g.id]) || {};
      const winA = a.winner === 'A';
      const winB = a.winner === 'B';
      const isDraw = a.winner === 'DRAW';
      const isVoid = a.winner === 'VOID';
      const hasMargin = isValidMargin(a.margin, false);
      const isDone = isDraw || isVoid || ((winA || winB) && hasMargin);
      const summary = isDone
        ? formatOutcomeLabel(g, a)
        : winA || winB
          ? `${winA ? g.teamA : g.teamB} · enter margin`
          : 'Enter real result';

      return `
        <article class="match-card ${isDone ? 'is-complete' : ''}" data-actual-card="${esc(g.id)}">
          <div class="match-card-top">
            <div class="row-gap">
              <span class="sport-tag">${esc(g.tag)}</span>
              <span class="section-label">Game ${idx + 1}</span>
            </div>
            <span class="match-pick-summary ${isDone ? 'is-set' : ''}" data-actual-summary="${esc(g.id)}">${esc(summary)}</span>
          </div>

          <div class="team-picker">
            <button type="button" class="team-btn ${winA ? 'is-selected' : ''}" data-actual-game="${esc(g.id)}" data-actual-winner="A">${esc(g.teamA)}</button>
            <span class="vs-label">vs</span>
            <button type="button" class="team-btn ${winB ? 'is-selected' : ''}" data-actual-game="${esc(g.id)}" data-actual-winner="B">${esc(g.teamB)}</button>
          </div>

          <div class="margin-row" data-actual-margin-row="${esc(g.id)}" ${isDraw || isVoid ? 'hidden' : ''}>
            <div class="margin-stepper">
              <span class="margin-label">Won by</span>
              <button type="button" class="step-btn" data-astep-game="${esc(g.id)}" data-astep="-1">−</button>
              <input
                type="text"
                inputmode="numeric"
                pattern="[0-9]*"
                maxlength="3"
                class="margin-input"
                placeholder="—"
                aria-label="Actual winning margin for ${esc(g.teamA)} vs ${esc(g.teamB)}"
                data-amargin-game="${esc(g.id)}"
                value="${hasMargin ? esc(a.margin) : ''}"
              />
              <button type="button" class="step-btn" data-astep-game="${esc(g.id)}" data-astep="1">+</button>
            </div>
            <div class="margin-presets">
              ${QUICK_MARGINS.map(
                (m) => `<button type="button" class="preset-btn ${hasMargin && a.margin === m ? 'is-active' : ''}" data-apreset-game="${esc(g.id)}" data-apreset-val="${m}">+${m}</button>`
              ).join('')}
            </div>
          </div>

          <div class="extra-outcome-row">
            <button type="button" class="extra-btn ${isDraw ? 'is-active' : ''}" data-actual-game="${esc(g.id)}" data-actual-winner="DRAW">Draw (0)</button>
            <button type="button" class="extra-btn ${isVoid ? 'is-active' : ''}" data-actual-game="${esc(g.id)}" data-actual-winner="VOID">Skip / Postponed</button>
          </div>
        </article>
      `;
    })
    .join('');
}

function bindActualsEditor(container, games, draftActuals, onChange) {
  const syncActualVisual = (gid) => {
    const g = games.find((x) => x.id === gid);
    const a = draftActuals[gid] || {};
    const winA = a.winner === 'A';
    const winB = a.winner === 'B';
    const isDraw = a.winner === 'DRAW';
    const isVoid = a.winner === 'VOID';
    const hasMargin = isValidMargin(a.margin, false);
    const isDone = isDraw || isVoid || ((winA || winB) && hasMargin);

    const card = container.querySelector(`[data-actual-card="${CSS.escape(gid)}"]`);
    if (card) {
      card.classList.toggle('is-complete', isDone);
      card.querySelectorAll('[data-actual-winner]').forEach((b) => {
        const w = b.dataset.actualWinner;
        const active = a.winner === w;
        if (b.classList.contains('team-btn')) b.classList.toggle('is-selected', active);
        else b.classList.toggle('is-active', active);
      });
      const mRow = card.querySelector(`[data-actual-margin-row="${CSS.escape(gid)}"]`);
      if (mRow) mRow.hidden = isDraw || isVoid;
      const inp = card.querySelector(`[data-amargin-game="${CSS.escape(gid)}"]`);
      if (inp && document.activeElement !== inp) inp.value = hasMargin ? String(a.margin) : '';
      card.querySelectorAll('[data-apreset-val]').forEach((b) => {
        b.classList.toggle('is-active', hasMargin && Number(b.dataset.apresetVal) === a.margin);
      });
      const sumEl = card.querySelector(`[data-actual-summary="${CSS.escape(gid)}"]`);
      if (sumEl && g) {
        sumEl.classList.toggle('is-set', isDone);
        sumEl.textContent = isDone
          ? formatOutcomeLabel(g, a)
          : winA || winB
            ? `${winA ? g.teamA : g.teamB} · enter margin`
            : 'Enter real result';
      }
    }
    if (onChange) onChange();
  };

  container.querySelectorAll('[data-actual-winner]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const gid = btn.dataset.actualGame;
      const w = btn.dataset.actualWinner;
      if (!draftActuals[gid]) draftActuals[gid] = {};
      draftActuals[gid].winner = w;
      if (w === 'DRAW' || w === 'VOID') draftActuals[gid].margin = 0;
      else if (draftActuals[gid].margin === 0) delete draftActuals[gid].margin;
      syncActualVisual(gid);
    });
  });

  container.querySelectorAll('[data-astep-game]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const gid = btn.dataset.astepGame;
      const d = Number(btn.dataset.astep);
      if (!draftActuals[gid]) draftActuals[gid] = {};
      const cur = isValidMargin(draftActuals[gid].margin, false) ? draftActuals[gid].margin : 0;
      draftActuals[gid].margin = Math.max(MIN_MARGIN, Math.min(MAX_MARGIN, cur + d));
      syncActualVisual(gid);
    });
  });

  container.querySelectorAll('[data-apreset-game]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const gid = btn.dataset.apresetGame;
      if (!draftActuals[gid]) draftActuals[gid] = {};
      draftActuals[gid].margin = Number(btn.dataset.apresetVal);
      syncActualVisual(gid);
    });
  });

  container.querySelectorAll('[data-amargin-game]').forEach((inp) => {
    inp.addEventListener('input', (e) => {
      const gid = inp.dataset.amarginGame;
      const digits = e.target.value.replace(/[^0-9]/g, '').slice(0, 3);
      e.target.value = digits;
      if (!draftActuals[gid]) draftActuals[gid] = {};
      if (!digits) {
        delete draftActuals[gid].margin;
      } else {
        const num = parseInt(digits, 10);
        draftActuals[gid].margin = num >= MIN_MARGIN && num <= MAX_MARGIN ? num : undefined;
      }
      syncActualVisual(gid);
    });
  });
}

function renderScoring(stage, snap) {
  const round = getCurrentRound(snap);
  if (!round) {
    renderLobby(stage, snap);
    return;
  }

  const host = isHost(snap);
  const games = getOrderedGames(round);
  const revealPicks = round.revealPicks !== false;
  const myStoredPicks =
    (snap.picks && snap.picks[round.id] && snap.picks[round.id][appState.uid]) || null;

  const modeKey = `scoring:${round.id}:${host}`;
  if (appState.lastViewKey === modeKey && host && stage.querySelector('#actuals-form')) {
    // Keep host's unsaved inputs completely untouched when snapshots arrive
    return;
  }
  appState.lastViewKey = modeKey;

  const myRecapHtml = myStoredPicks
    ? `
      <section class="card card-padded stack-sm">
        <span class="section-label">Your locked picks (only visible to you)</span>
        <div class="recap-grid">
          ${games
            .map(
              (g) => `<span class="recap-chip"><span class="sport-tag">${esc(g.tag)}</span> ${esc(g.teamA)} vs ${esc(g.teamB)}: <strong>${esc(formatCompactPick(g, myStoredPicks[g.id]))}</strong></span>`
            )
            .join('')}
        </div>
      </section>`
    : '';

  if (!host) {
    stage.innerHTML = `
      <div class="view-stack">
        <section class="card card-padded stack-md">
          <div class="row-between">
            <span class="section-label">Round ${round.number}${round.title ? ` · ${esc(round.title)}` : ''}</span>
            ${renderStepper('scoring')}
          </div>
          <h1 class="card-title" style="font-size:clamp(1.45rem,4vw,1.9rem);">Predictions locked — waiting on final scores</h1>
          <div class="subtle-banner tone-gold">
            <div>
              <strong>${ICONS.lock} Picks frozen &amp; new joins closed:</strong>
              ${
                revealPicks
                  ? 'Everyone’s predictions remain hidden while waiting for games to finish, then picks &amp; standings appear automatically once published.'
                  : 'Individual picks stay private even after results are published — only ranks &amp; scores will appear automatically.'
              }
            </div>
          </div>
          <div class="guest-slate-list">
            ${games
              .map(
                (g) => `
                <div class="guest-slate-row">
                  <span class="sport-tag">${esc(g.tag)}</span>
                  <span>${esc(g.teamA)} <span class="text-muted">vs</span> ${esc(g.teamB)}</span>
                </div>`
              )
              .join('')}
          </div>
        </section>
        ${myRecapHtml}
      </div>
    `;
    return;
  }

  const checkAll = validateActualResults(round, appState.draftActuals);
  const actualCardsHtml = buildActualsCardsHtml(games, appState.draftActuals);

  stage.innerHTML = `
    <div class="view-stack">
      <section class="card card-padded stack-md">
        <div class="row-between">
          <span class="section-label">Round ${round.number}${round.title ? ` · ${esc(round.title)}` : ''}</span>
          ${renderStepper('scoring')}
        </div>
        <div class="row-between">
          <h1 class="card-title" style="font-size:clamp(1.45rem,4vw,1.9rem);">Enter the real game results</h1>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-unlock-picks">
            ${ICONS.unlock} Unlock predictions
          </button>
        </div>
        <div class="subtle-banner tone-gold">
          <div>
            <strong>${ICONS.lock} Picks frozen &amp; new joins closed.</strong> Fill in each actual winner and margin once the games finish, then publish to rank everyone
            ${revealPicks ? 'and reveal everyone’s picks.' : '(individual picks stay hidden — ranks &amp; scores only).'}
            Need to let someone join or edit? Tap <strong>Unlock predictions</strong> above — picks are still completely hidden.
          </div>
        </div>
      </section>

      <div class="match-list" id="actuals-form">${actualCardsHtml}</div>

      <div class="submit-dock">
        <span class="text-muted" id="actuals-progress-text" style="font-weight:600;color:var(--ink-2);">
          ${checkAll.valid ? 'All final scores entered — ready to rank!' : esc(checkAll.error)}
        </span>
        <button type="button" class="btn btn-primary" id="btn-publish-results" ${checkAll.valid ? '' : 'disabled'}>
          Publish Results &amp; Rank →
        </button>
      </div>

      ${myRecapHtml}
    </div>
  `;

  stage.querySelector('#btn-unlock-picks').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Unlock predictions?',
      message:
        'Room entry will reopen so new players can join and everyone can submit or edit their picks again. All picks remain completely hidden.',
      confirmLabel: 'Unlock predictions',
    });
    if (!ok) return;
    try {
      await appState.transport.unlockPicks(snap.meta.code, round.id);
      showToast('Predictions unlocked — players can join and edit picks again.', 'success');
    } catch (err) {
      showToast(err.message || 'Could not unlock predictions.', 'error');
    }
  });

  bindActualsEditor(stage, games, appState.draftActuals, () => {
    const chk = validateActualResults(round, appState.draftActuals);
    const progEl = stage.querySelector('#actuals-progress-text');
    const pubBtn = stage.querySelector('#btn-publish-results');
    if (progEl) progEl.textContent = chk.valid ? 'All final scores entered — ready to rank!' : chk.error;
    if (pubBtn) pubBtn.disabled = !chk.valid || appState.publishingActuals;
  });

  const pubBtn = stage.querySelector('#btn-publish-results');
  pubBtn.addEventListener('click', async () => {
    if (appState.publishingActuals) return;
    const chk = validateActualResults(round, appState.draftActuals);
    if (!chk.valid) {
      showToast(chk.error, 'error');
      return;
    }
    appState.publishingActuals = true;
    pubBtn.disabled = true;
    pubBtn.textContent = 'Publishing…';
    try {
      await appState.transport.saveActualsAndReveal(snap.meta.code, round.id, chk.actuals);
      appState.publishingActuals = false;
      appState.draftActuals = {};
      showToast('Results published!', 'success');
    } catch (err) {
      appState.publishingActuals = false;
      pubBtn.disabled = false;
      pubBtn.textContent = 'Publish Results & Rank →';
      showToast(err.message || 'Could not publish results.', 'error');
    }
  });
}

/* ==========================================================================
   5. Results & Final Standings Screen
   ========================================================================== */

function renderResults(stage, snap) {
  const round = getCurrentRound(snap);
  if (!round) {
    renderLobby(stage, snap);
    return;
  }

  appState.lastViewKey = `results:${round.id}`;
  const host = isHost(snap);
  const picks = (snap.picks && snap.picks[round.id]) || {};
  const results = computePickemResults(round, picks);
  const completedOthers = getCompletedRounds(snap, round.id);

  const actualsHtml = results.games
    .map(
      (g) => `
      <span class="actual-pill">
        <span class="sport-tag">${esc(g.tag)}</span>
        <span>${esc(formatOutcomeLabel(g, round.actuals && round.actuals[g.id]))}</span>
      </span>`
    )
    .join('');

  const awardsHtml =
    results.awards.length > 0
      ? `<div class="awards-row" aria-label="Round highlights">
          ${results.awards
            .map(
              (a) => `
              <div class="award-card tone-${esc(a.tone)}">
                <div class="award-label">${esc(a.label)}</div>
                <div class="award-name">${esc(a.names)}</div>
                <div class="award-detail">${esc(a.detail)}</div>
              </div>`
            )
            .join('')}
        </div>`
      : '';

  const revealPicks = results.revealPicks;

  const rowsHtml = results.rows
    .map((row) => {
      const isTop = row.rank === 1 && row.submitted;
      const isMe = row.uid === appState.uid;

      const pillsHtml =
        revealPicks && row.submitted
          ? row.details
              .filter((d) => !d.voided)
              .map((d) => {
                const cls = d.exact ? 'is-exact' : d.correct ? 'is-hit' : 'is-miss';
                const mark = d.exact ? '★' : d.correct ? '✓' : '✗';
                const distNote = d.distance === 0 ? 'exact' : `${d.distance} off`;
                return `
                  <span class="pick-badge ${cls}" title="${esc(d.teamA)} vs ${esc(d.teamB)}: ${esc(distNote)}">
                    <span>${mark}</span>
                    <span>${esc(formatCompactPick(d, d.pick))}</span>
                  </span>`;
              })
              .join('')
          : '';

      return `
        <article class="lb-row ${isTop ? 'is-first' : ''}">
          <div class="lb-top">
            <div class="lb-left">
              <div class="rank-badge ${isTop ? 'rank-1' : ''}">${row.rank !== null ? `#${row.rank}` : '—'}</div>
              ${renderAvatar(row.name, row.colorIndex)}
              <div class="lb-name-wrap">
                <div class="lb-name">
                  <span>${esc(row.name)}</span>
                  ${isMe ? '<span class="badge badge-neutral">You</span>' : ''}
                </div>
                <div class="lb-sub">
                  ${
                    row.submitted
                      ? revealPicks && row.exactCount > 0
                        ? `${row.exactCount} exact margin call${row.exactCount === 1 ? '' : 's'}`
                        : `${row.evaluatedCount} game${row.evaluatedCount === 1 ? '' : 's'} scored`
                      : 'Did not submit picks'
                  }
                </div>
              </div>
            </div>

            ${
              row.submitted
                ? `<div class="lb-score-block">
                    <div class="score-metric">
                      <span class="score-big">${row.correctCount}/${row.scoredCount}</span>
                      <span class="score-sub">correct</span>
                    </div>
                    <div class="score-metric">
                      <span class="score-dist">${row.totalDistance}</span>
                      <span class="score-sub">${row.totalDistance === 1 ? 'pt off' : 'pts off'}</span>
                    </div>
                  </div>`
                : '<span class="text-muted">—</span>'
            }
          </div>
          ${pillsHtml ? `<div class="picks-chip-row">${pillsHtml}</div>` : ''}
        </article>
      `;
    })
    .join('');

  // In Hidden-picks mode, still show ONLY the viewer's own picks privately so they can check their own score
  const myResultRow = !revealPicks ? results.rows.find((r) => r.uid === appState.uid && r.submitted) : null;
  const myPrivateBreakdownHtml = myResultRow
    ? `
      <section class="card card-padded stack-sm" id="private-own-picks" aria-label="Your private picks">
        <div class="row-between">
          <span class="section-label">${ICONS.lock} Your picks (only visible to you)</span>
          <span class="badge badge-neutral">Others’ picks are hidden</span>
        </div>
        <div class="picks-chip-row" style="border-top:none;padding-top:2px;">
          ${myResultRow.details
            .filter((d) => !d.voided)
            .map((d) => {
              const cls = d.exact ? 'is-exact' : d.correct ? 'is-hit' : 'is-miss';
              const mark = d.exact ? '★' : d.correct ? '✓' : '✗';
              const distNote = d.distance === 0 ? 'exact' : `${d.distance} off`;
              return `<span class="pick-badge ${cls}"><span>${mark}</span><span>${esc(formatCompactPick(d, d.pick))}</span><span class="dist-note">· ${esc(distNote)}</span></span>`;
            })
            .join('')}
        </div>
      </section>`
    : '';

  stage.innerHTML = `
    <div class="view-stack">
      <section class="card card-padded stack-md">
        <div class="row-between">
          <span class="section-label">Round ${round.number} Final · ${results.submittedCount} of ${results.eligibleCount} submitted</span>
          ${renderStepper('results')}
        </div>

        <h1 class="card-title" style="font-size:clamp(1.5rem,4vw,2rem);">
          ${esc(round.title || `Round ${round.number} Standings`)}
        </h1>

        <div class="stack-sm">
          <div class="row-between">
            <div class="row-gap" style="gap:6px;">
              <span class="section-label">Actual results</span>
              ${round.actualsUpdatedAt ? '<span class="badge badge-neutral">Edited</span>' : ''}
            </div>
            ${
              host
                ? `<button type="button" class="btn btn-ghost btn-xs" id="btn-edit-results">${ICONS.edit} Edit results</button>`
                : ''
            }
          </div>
          <div class="actuals-strip">${actualsHtml}</div>
        </div>

        <div class="row-between">
          <span class="text-muted">
            ${
              revealPicks
                ? 'Most correct winners · Tie-breaker: lowest signed margin distance'
                : 'Individual picks hidden · Ranked by correct winners &amp; margin distance'
            }
          </span>
          <div class="row-gap">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-save-image">${ICONS.image} Save image</button>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-summary">${ICONS.copy} Copy text</button>
            ${host ? '<button type="button" class="btn btn-primary btn-sm" id="btn-next-round">New round →</button>' : ''}
          </div>
        </div>
      </section>

      ${awardsHtml}

      ${myPrivateBreakdownHtml}

      <section class="stack-md" aria-label="Final standings">
        <div class="row-between">
          <h2 class="card-title" style="font-size:1.1rem;">Final Standings</h2>
          <span class="text-muted">${results.rows.length} player${results.rows.length === 1 ? '' : 's'}</span>
        </div>
        <div class="standings-list">${rowsHtml}</div>
      </section>

      ${completedOthers.length > 0 ? renderHistoryCard(snap, completedOthers) : ''}
    </div>
  `;

  stage.querySelector('#btn-save-image').addEventListener('click', () => {
    openShareImageModal(round, picks);
  });

  const editResultsBtn = stage.querySelector('#btn-edit-results');
  if (editResultsBtn) {
    editResultsBtn.addEventListener('click', () => {
      openEditActualsModal(snap, round);
    });
  }

  stage.querySelector('#btn-copy-summary').addEventListener('click', async () => {
    const ok = await copyToClipboard(buildShareSummary(round, picks));
    showToast(ok ? 'Standings copied!' : 'Copy failed.', ok ? 'success' : 'error');
  });

  const nextBtn = stage.querySelector('#btn-next-round');
  if (nextBtn) {
    nextBtn.addEventListener('click', async () => {
      try {
        await appState.transport.returnToLobby(snap.meta.code);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  bindHistoryActions(stage, snap);
}

function renderHistoryCard(snap, completedRounds) {
  const host = isHost(snap);
  const itemsHtml = completedRounds
    .map((r) => {
      const picks = (snap.picks && snap.picks[r.id]) || {};
      const res = computePickemResults(r, picks);
      const mini = res.rows
        .filter((row) => row.submitted)
        .map(
          (row) =>
            `<span class="recap-chip">#${row.rank} ${esc(row.name)} <strong>${row.correctCount}/${row.scoredCount}</strong> <span class="text-muted">(${row.totalDistance} off)</span></span>`
        )
        .join('');
      return `
        <details class="history-item">
          <summary>
            <span>
              <span class="section-label" style="margin-right:6px;">R${r.number}</span>
              ${esc(r.title || `${res.games.length} games`)}
            </span>
            <span class="badge badge-neutral">${res.games.length} game${res.games.length === 1 ? '' : 's'}</span>
          </summary>
          <div class="recap-grid">${mini || '<span class="text-muted">No submissions</span>'}</div>
          <div class="row-gap" style="margin-top:8px;">
            <button type="button" class="btn btn-ghost btn-xs" data-save-history-img="${esc(r.id)}">${ICONS.image} Save image</button>
            <button type="button" class="btn btn-ghost btn-xs" data-copy-history="${esc(r.id)}">${ICONS.copy} Copy text</button>
            ${host ? `<button type="button" class="btn btn-ghost btn-xs" data-edit-history-actuals="${esc(r.id)}">${ICONS.edit} Edit results</button>` : ''}
          </div>
        </details>
      `;
    })
    .join('');

  return `
    <section class="card card-padded stack-sm" aria-label="Previous rounds">
      <h2 class="card-title" style="font-size:1rem;">Previous Rounds (${completedRounds.length})</h2>
      <div>${itemsHtml}</div>
    </section>
  `;
}

function bindHistoryActions(stage, snap) {
  stage.querySelectorAll('[data-save-history-img]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rid = btn.dataset.saveHistoryImg;
      const r = snap.rounds && snap.rounds[rid];
      if (!r) return;
      openShareImageModal(r, (snap.picks && snap.picks[rid]) || {});
    });
  });

  stage.querySelectorAll('[data-copy-history]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rid = btn.dataset.copyHistory;
      const r = snap.rounds && snap.rounds[rid];
      if (!r) return;
      const ok = await copyToClipboard(buildShareSummary(r, (snap.picks && snap.picks[rid]) || {}));
      showToast(ok ? `Round ${r.number} copied!` : 'Copy failed.', ok ? 'success' : 'error');
    });
  });

  stage.querySelectorAll('[data-edit-history-actuals]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rid = btn.dataset.editHistoryActuals;
      const r = snap.rounds && snap.rounds[rid];
      if (!r) return;
      openEditActualsModal(snap, r);
    });
  });
}

function openEditActualsModal(snap, round) {
  const games = getOrderedGames(round);
  const localDraft = JSON.parse(JSON.stringify(round.actuals || {}));
  let saving = false;

  openModal({
    title: `Edit Round ${round.number} Results`,
    bodyHtml: `
      <p class="text-muted" style="margin:0;">
        Fix any incorrect game score below. Rankings and distances recalculate immediately for everyone — players’ picks stay frozen.
      </p>
      <div class="match-list" id="edit-actuals-list">
        ${buildActualsCardsHtml(games, localDraft)}
      </div>
      <p class="text-error" id="edit-actuals-err" hidden style="margin:0;"></p>
    `,
    footerHtml: `
      <button type="button" class="btn btn-ghost btn-sm" id="btn-edit-actuals-cancel">Cancel</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-save-edited-actuals">Save &amp; Recalculate</button>
    `,
    onMount: ({ bodyEl, footerEl, close }) => {
      const errEl = bodyEl.querySelector('#edit-actuals-err');
      const saveBtn = footerEl.querySelector('#btn-save-edited-actuals');
      const cancelBtn = footerEl.querySelector('#btn-edit-actuals-cancel');

      const refreshValidity = () => {
        const chk = validateActualResults(round, localDraft);
        saveBtn.disabled = !chk.valid || saving;
        if (!chk.valid) {
          errEl.textContent = chk.error;
          errEl.hidden = false;
        } else {
          errEl.hidden = true;
        }
      };

      bindActualsEditor(bodyEl, games, localDraft, refreshValidity);
      refreshValidity();

      cancelBtn.addEventListener('click', close);

      saveBtn.addEventListener('click', async () => {
        if (saving) return;
        const chk = validateActualResults(round, localDraft);
        if (!chk.valid) {
          errEl.textContent = chk.error;
          errEl.hidden = false;
          return;
        }
        saving = true;
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving…';
        try {
          await appState.transport.updateActuals(snap.meta.code, round.id, chk.actuals);
          close();
          showToast('Results updated — standings recalculated!', 'success');
        } catch (err) {
          saving = false;
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save & Recalculate';
          errEl.textContent = err.message || 'Could not update results.';
          errEl.hidden = false;
        }
      });
    },
  });
}

/* ==========================================================================
   Modals: Save/Share Image & Online Firebase Setup
   ========================================================================== */

function openShareImageModal(round, picks) {
  let currentAsset = null;

  openModal({
    title: `Save Round ${round.number} Image`,
    bodyHtml: `
      <div class="share-preview-frame">
        <span class="text-muted" id="share-img-loading">Rendering photo…</span>
        <img id="share-img-preview" class="share-preview-img" alt="Round ${esc(round.number)} standings card" hidden />
      </div>
      <div class="share-preview-meta">
        <span id="share-img-layout-note">Preparing standings card…</span>
        <span>Tip: on iPhone/Android you can press &amp; hold the image to save it</span>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary btn-sm" id="btn-share-download" disabled>${ICONS.download} Download PNG</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-share-native" hidden>${ICONS.share} Share / Save</button>
    `,
    onMount: async ({ bodyEl, footerEl }) => {
      const imgEl = bodyEl.querySelector('#share-img-preview');
      const loadingEl = bodyEl.querySelector('#share-img-loading');
      const noteEl = bodyEl.querySelector('#share-img-layout-note');
      const dlBtn = footerEl.querySelector('#btn-share-download');
      const shareBtn = footerEl.querySelector('#btn-share-native');

      try {
        const asset = await renderPickemShareImage(round, picks);
        currentAsset = asset;
        imgEl.src = asset.dataUrl;
        imgEl.hidden = false;
        loadingEl.hidden = true;
        noteEl.textContent = `${asset.layout.label} · ${asset.width}×${asset.height} PNG`;
        dlBtn.disabled = false;

        const nativeSupported = canNativeShareFile(asset.file);
        shareBtn.hidden = !nativeSupported;
        shareBtn.disabled = false;
        if (nativeSupported) {
          dlBtn.classList.replace('btn-primary', 'btn-secondary');
        } else {
          dlBtn.classList.replace('btn-secondary', 'btn-primary');
        }
      } catch (err) {
        console.error('Share image render failed:', err);
        loadingEl.textContent = 'Could not generate image on this browser.';
        showToast(err.message || 'Could not generate image.', 'error');
      }

      dlBtn.addEventListener('click', () => {
        if (!currentAsset) return;
        const a = document.createElement('a');
        let objUrl = null;
        if (currentAsset.blob) {
          objUrl = URL.createObjectURL(currentAsset.blob);
          a.href = objUrl;
        } else {
          a.href = currentAsset.dataUrl;
        }
        a.download = currentAsset.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        if (objUrl) setTimeout(() => URL.revokeObjectURL(objUrl), 4000);
        showToast('Saved standings image!', 'success');
      });

      shareBtn.addEventListener('click', async () => {
        if (!currentAsset || !currentAsset.file) return;
        try {
          await navigator.share({
            files: [currentAsset.file],
            title: `Pick’Em — Round ${round.number}`,
            text: round.title || 'Pick’Em Standings',
          });
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          showToast('Share unavailable — tap Download PNG instead.');
        }
      });
    },
  });
}

function openFirebaseSetupModal() {
  const isOnline = appState.transport && appState.transport.mode === 'firebase';
  const currentJson = appState.activeConfig ? JSON.stringify(appState.activeConfig, null, 2) : '';
  const fromFile = appState.configSource === 'file';

  openModal({
    title: isOnline ? 'Online Mode (Firebase)' : 'Connect Online Play (Firebase)',
    bodyHtml: `
      <div class="subtle-banner ${isOnline ? 'tone-primary' : ''}">
        <div>
          ${
            isOnline
              ? `<strong>Connected to Firebase project:</strong> <code>${esc(appState.activeConfig.projectId)}</code> (${fromFile ? 'via config.js' : 'saved in this browser'}).`
              : 'Currently in <strong>Local Demo Mode</strong>. Connect your free Firebase Realtime Database (you can reuse your existing project — Pick’Em stores rooms under <code>/pickemRooms</code>).'
          }
        </div>
      </div>

      <ol style="margin:0;padding-left:18px;font-size:0.86rem;color:var(--ink-2);line-height:1.6;">
        <li>Use a free project at <strong>console.firebase.google.com</strong> with <strong>Anonymous Auth</strong> enabled.</li>
        <li>In <strong>Realtime Database → Rules</strong>, add the <code>pickemRooms</code> rules from <code>database.rules.json</code> and publish.</li>
        <li>Paste your <code>firebaseConfig</code> snippet below (or into <code>config.js</code> / GitHub secret <code>FIREBASE_CONFIG_JSON</code>).</li>
      </ol>

      <div class="field">
        <label class="field-label" for="firebase-cfg-input" style="justify-content:flex-start;gap:5px;flex-wrap:wrap;">
          <span>Paste <code>firebaseConfig</code> snippet or JSON</span>
        </label>
        <textarea
          id="firebase-cfg-input"
          class="textarea"
          placeholder='{\n  "apiKey": "...",\n  "authDomain": "my-app.firebaseapp.com",\n  "databaseURL": "https://my-app-default-rtdb.firebaseio.com",\n  "projectId": "my-app",\n  "appId": "1:...:web:..."\n}'
        >${esc(currentJson)}</textarea>
      </div>
      <p class="text-error" id="firebase-cfg-err" hidden style="margin:0;"></p>
    `,
    footerHtml: `
      ${isOnline && !fromFile ? '<button type="button" class="btn btn-ghost btn-sm" id="btn-switch-local">Switch to Local Demo</button>' : ''}
      <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-config-js" ${isOnline ? '' : 'hidden'}>Copy config.js</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-save-firebase">Save &amp; Connect</button>
    `,
    onMount: ({ bodyEl, footerEl, close }) => {
      const textarea = bodyEl.querySelector('#firebase-cfg-input');
      const errEl = bodyEl.querySelector('#firebase-cfg-err');
      const saveBtn = footerEl.querySelector('#btn-save-firebase');
      const copyJsBtn = footerEl.querySelector('#btn-copy-config-js');
      const localBtn = footerEl.querySelector('#btn-switch-local');

      if (copyJsBtn) {
        copyJsBtn.addEventListener('click', async () => {
          const ok = await copyToClipboard(
            `export const FIREBASE_CONFIG = ${JSON.stringify(appState.activeConfig, null, 2)};\n`
          );
          showToast(ok ? 'Copied config.js snippet!' : 'Copy failed.', ok ? 'success' : 'error');
        });
      }

      if (localBtn) {
        localBtn.addEventListener('click', async () => {
          saveStoredFirebaseConfig(null);
          exitRoomLocalState(true);
          await initTransport(null, 'none');
          close();
          showToast('Switched to Local Demo mode.');
          render();
        });
      }

      saveBtn.addEventListener('click', async () => {
        errEl.hidden = true;
        let parsed;
        try {
          parsed = parseFirebaseConfigInput(textarea.value);
          if (!parsed) throw new Error('Paste your Firebase web config first.');
        } catch (err) {
          errEl.textContent = err.message || 'Invalid Firebase config.';
          errEl.hidden = false;
          return;
        }
        saveBtn.disabled = true;
        saveBtn.textContent = 'Connecting…';
        try {
          saveStoredFirebaseConfig(parsed);
          exitRoomLocalState(true);
          await initTransport(parsed, 'browser');
          if (appState.transport.mode !== 'firebase') {
            throw new Error('Could not connect with this Firebase config.');
          }
          close();
          showToast('Connected to Firebase online mode!', 'success');
          render();
        } catch (err) {
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save & Connect';
          errEl.textContent = err.message || 'Could not connect.';
          errEl.hidden = false;
        }
      });
    },
  });
}

async function handleLeaveRoom() {
  if (!appState.roomCode) return;
  const snap = appState.snapshot;
  const host = isHost(snap);
  const realOthers = snap && snap.members
    ? Object.values(snap.members).filter((m) => m.uid !== appState.uid && !m.isBot)
    : [];
  const msg =
    host && realOthers.length === 0
      ? 'Leaving will close this empty room.'
      : host
        ? 'Host control will pass automatically to the next player.'
        : 'You can rejoin later with the room code unless the host locks the room.';
  const ok = await confirmDialog({ title: 'Leave this room?', message: msg, confirmLabel: 'Leave room' });
  if (!ok) return;

  const code = appState.roomCode;
  try {
    await appState.transport.leaveRoom(code);
  } catch (err) {
    console.warn('Leave error:', err);
  }
  exitRoomLocalState(true);
  render();
}

/* ==========================================================================
   Bootstrap
   ========================================================================== */

async function bootstrap() {
  const { source, config } = resolveInitialConfig();
  await initTransport(config, source);

  const connBtn = document.getElementById('btn-connection-status');
  if (connBtn) connBtn.addEventListener('click', openFirebaseSetupModal);
  window.addEventListener('resize', updateConnectionPill);

  const brandLink = document.getElementById('brand-link');
  if (brandLink) {
    brandLink.addEventListener('click', (e) => {
      e.preventDefault();
      if (appState.roomCode) handleLeaveRoom();
      else {
        appState.landingTab = 'create';
        appState.entryError = '';
        render();
      }
    });
  }

  const params = new URLSearchParams(window.location.search);
  const urlRoom = normalizeRoomCode(params.get('room') || '');
  let savedRoom = '';
  try {
    savedRoom = normalizeRoomCode(sessionStorage.getItem(ACTIVE_ROOM_KEY) || '');
  } catch {
    savedRoom = '';
  }

  if (savedRoom && (!urlRoom || urlRoom === savedRoom) && isValidRoomCode(savedRoom)) {
    appState.roomCode = savedRoom;
    enterRoomSubscription(savedRoom);
    return;
  }

  if (urlRoom && isValidRoomCode(urlRoom)) {
    // If returning on the same device/browser (e.g. phone hours later after games finish), auto-rejoin directly
    if (appState.transport && typeof appState.transport.hasExistingMember === 'function') {
      const alreadyMember = await appState.transport.hasExistingMember(urlRoom);
      if (alreadyMember) {
        enterRoomSubscription(urlRoom);
        return;
      }
    }
    appState.landingTab = 'join';
    appState.joinCodeInput = urlRoom;
  }

  render();
}

bootstrap();
