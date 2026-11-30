/**
 * Online Multiplayer Transport powered by Firebase Realtime Database + Anonymous Auth.
 * Stores rooms under `/pickemRooms/$roomCode` so it can safely share a Firebase project
 * with Out of Ten (`/rooms`) or run in its own standalone Firebase project.
 */

import {
  AVATAR_COLORS,
  MAX_GAMES_PER_ROUND,
  MAX_PLAYERS,
  generateRoomCode,
  normalizeRoomCode,
  sanitizeName,
  sanitizeTag,
  sanitizeTeam,
  sanitizeTitle,
  validateActualResults,
  validatePlayerPicks,
  validateSlateGames,
} from './engine.js';

const FB_VERSION = '10.14.1';
const FB_BASE = `https://www.gstatic.com/firebasejs/${FB_VERSION}`;
const ROOT = 'pickemRooms';
const OVERRIDE_KEY = 'pickem:firebase-config';

export function loadStoredFirebaseConfig() {
  try {
    const raw = localStorage.getItem(OVERRIDE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return isValidFirebaseConfig(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveStoredFirebaseConfig(config) {
  if (!config) {
    localStorage.removeItem(OVERRIDE_KEY);
    return;
  }
  localStorage.setItem(OVERRIDE_KEY, JSON.stringify(config));
}

export function isValidFirebaseConfig(cfg) {
  return Boolean(
    cfg &&
      typeof cfg === 'object' &&
      typeof cfg.apiKey === 'string' &&
      cfg.apiKey.trim() &&
      typeof cfg.databaseURL === 'string' &&
      /^https:\/\/.+/i.test(cfg.databaseURL.trim()) &&
      typeof cfg.projectId === 'string' &&
      cfg.projectId.trim() &&
      typeof cfg.appId === 'string' &&
      cfg.appId.trim()
  );
}

export function parseFirebaseConfigInput(rawText) {
  const text = (rawText || '').trim();
  if (!text) return null;

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Paste the firebaseConfig object starting with { and ending with }.');
  }

  let body = text.slice(start, end + 1);
  try {
    return sanitizeConfigFields(JSON.parse(body));
  } catch {
    body = body
      .replace(
        /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
        (token) => {
          if (token.startsWith('"')) return token;
          if (token.startsWith("'")) {
            const inner = token.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"');
            return `"${inner}"`;
          }
          return '';
        }
      )
      .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":')
      .replace(/,\s*([}\]])/g, '$1');
    return sanitizeConfigFields(JSON.parse(body));
  }
}

function sanitizeConfigFields(obj) {
  const clean = {
    apiKey: String(obj.apiKey || '').trim(),
    authDomain: String(obj.authDomain || `${obj.projectId || ''}.firebaseapp.com`).trim(),
    databaseURL: String(obj.databaseURL || '').trim(),
    projectId: String(obj.projectId || '').trim(),
    appId: String(obj.appId || '').trim(),
  };
  if (!isValidFirebaseConfig(clean)) {
    throw new Error('Missing required fields: apiKey, databaseURL (https://...), projectId, appId.');
  }
  return clean;
}

export class FirebaseTransport {
  constructor(config) {
    this.mode = 'firebase';
    this.supportsBots = false;
    this.config = config;
    this.uid = null;
    this.app = null;
    this.auth = null;
    this.db = null;
    this.sdk = null;
    this._activeUnsubs = [];
  }

  async init() {
    if (this.uid && this.db) return this.uid;

    const [appMod, authMod, dbMod] = await Promise.all([
      import(`${FB_BASE}/firebase-app.js`),
      import(`${FB_BASE}/firebase-auth.js`),
      import(`${FB_BASE}/firebase-database.js`),
    ]);

    this.sdk = { appMod, authMod, dbMod };
    const existing = appMod.getApps().find((a) => a.name === 'pick-em');
    if (existing) await appMod.deleteApp(existing);

    this.app = appMod.initializeApp(this.config, 'pick-em');
    this.auth = authMod.getAuth(this.app);
    this.db = dbMod.getDatabase(this.app);

    const existingUser = await new Promise((resolve) => {
      const unsub = authMod.onAuthStateChanged(this.auth, (user) => {
        unsub();
        resolve(user);
      });
    });

    if (existingUser) {
      this.uid = existingUser.uid;
    } else {
      const cred = await authMod.signInAnonymously(this.auth);
      this.uid = cred.user.uid;
    }
    return this.uid;
  }

  getUid() {
    return this.uid;
  }

  dispose() {
    this._activeUnsubs.forEach((fn) => {
      try {
        fn();
      } catch {
        // Ignore
      }
    });
    this._activeUnsubs = [];
  }

  _ref(path) {
    return this.sdk.dbMod.ref(this.db, `${ROOT}/${path}`);
  }

  async createRoom({ name, colorIndex = 0 }) {
    const { get, set } = this.sdk.dbMod;
    const cleanName = sanitizeName(name);
    if (!cleanName) throw new Error('Please enter a nickname first.');
    const safeColor = ((Number(colorIndex) || 0) % AVATAR_COLORS.length + AVATAR_COLORS.length) % AVATAR_COLORS.length;

    let code = generateRoomCode(6);
    for (let i = 0; i < 6; i += 1) {
      const snap = await get(this._ref(`${code}/meta`));
      if (!snap.exists()) break;
      code = generateRoomCode(6);
    }

    const now = Date.now();
    await set(this._ref(`${code}/meta`), {
      code,
      hostUid: this.uid,
      phase: 'lobby',
      roundCount: 0,
      locked: false,
      draftTitle: '',
      draftRevealPicks: true,
      draftGames: [
        { tag: 'NBA', teamA: '', teamB: '' },
        { tag: 'NBA', teamA: '', teamB: '' },
      ],
      createdAt: now,
      updatedAt: now,
    });
    await set(this._ref(`${code}/members/${this.uid}`), {
      uid: this.uid,
      name: cleanName,
      colorIndex: safeColor,
      joinedAt: now,
    });
    return { code };
  }

  async hasExistingMember(code) {
    const { get } = this.sdk.dbMod;
    const cleanCode = normalizeRoomCode(code);
    try {
      const snap = await get(this._ref(`${cleanCode}/members/${this.uid}`));
      return snap.exists();
    } catch {
      return false;
    }
  }

  async joinRoom({ code, name, colorIndex = 0 }) {
    const { get, set } = this.sdk.dbMod;
    const cleanCode = normalizeRoomCode(code);
    const cleanName = sanitizeName(name);
    if (!cleanName) throw new Error('Please enter a nickname first.');
    const safeColor = ((Number(colorIndex) || 0) % AVATAR_COLORS.length + AVATAR_COLORS.length) % AVATAR_COLORS.length;

    const metaSnap = await get(this._ref(`${cleanCode}/meta`));
    if (!metaSnap.exists()) {
      throw new Error(`Room "${cleanCode}" wasn’t found. Double-check the code with your host.`);
    }
    const meta = metaSnap.val();
    const membersSnap = await get(this._ref(`${cleanCode}/members`));
    const members = membersSnap.exists() ? membersSnap.val() : {};
    const existing = members[this.uid];

    if (!existing && meta.hostUid !== this.uid) {
      if (meta.phase === 'scoring') {
        throw new Error('Predictions are locked for this round — new players can’t join while waiting for results.');
      }
      if (meta.locked) {
        throw new Error('This room is locked by the host right now.');
      }
    }
    if (!existing && Object.keys(members).length >= MAX_PLAYERS) {
      throw new Error(`This room is full (max ${MAX_PLAYERS} players).`);
    }

    const profile = {
      uid: this.uid,
      name: cleanName,
      colorIndex: safeColor,
      joinedAt: existing ? existing.joinedAt : Date.now(),
    };
    await set(this._ref(`${cleanCode}/members/${this.uid}`), profile);

    if (meta.phase === 'predicting' && meta.currentRoundId) {
      try {
        await set(this._ref(`${cleanCode}/rounds/${meta.currentRoundId}/playerSnapshots/${this.uid}`), profile);
      } catch {
        // Non-fatal if host locked at the exact same moment
      }
    }
    return { code: cleanCode };
  }

  subscribeRoom(code, onSnapshot, onError) {
    const { onValue } = this.sdk.dbMod;
    const clean = normalizeRoomCode(code);
    const state = {
      metaLoaded: false,
      meta: null,
      members: {},
      rounds: {},
      submitted: {},
      picks: {},
    };

    // Align subscriptions strictly with database.rules.json:
    // - While phase is 'predicting' or 'scoring', subscribe ONLY to own picks!
    // - Once phase is 'results', subscribe to the full picks/{roundId} node.
    const pickSubs = new Map();

    const emit = () => {
      if (!state.metaLoaded) return;
      if (!state.meta) {
        onSnapshot({ exists: false });
        return;
      }
      onSnapshot({
        exists: true,
        meta: state.meta,
        members: state.members || {},
        rounds: state.rounds || {},
        submitted: state.submitted || {},
        picks: { ...state.picks },
      });
    };

    const syncPickSubscriptions = () => {
      const rounds = state.rounds || {};
      for (const [roundId, entry] of pickSubs.entries()) {
        if (!rounds[roundId]) {
          entry.unsub();
          pickSubs.delete(roundId);
          delete state.picks[roundId];
        }
      }
      for (const [roundId, round] of Object.entries(rounds)) {
        const desiredMode = round.phase === 'results' ? 'all' : 'mine';
        const existing = pickSubs.get(roundId);
        if (existing && existing.mode === desiredMode) continue;
        if (existing) {
          existing.unsub();
          pickSubs.delete(roundId);
        }
        if (desiredMode === 'all') {
          const unsub = onValue(
            this._ref(`${clean}/picks/${roundId}`),
            (snap) => {
              state.picks[roundId] = snap.exists() ? snap.val() : {};
              emit();
            },
            (err) => onError && onError(err)
          );
          pickSubs.set(roundId, { mode: 'all', unsub });
        } else {
          const unsub = onValue(
            this._ref(`${clean}/picks/${roundId}/${this.uid}`),
            (snap) => {
              state.picks[roundId] = snap.exists() ? { [this.uid]: snap.val() } : {};
              emit();
            },
            (err) => onError && onError(err)
          );
          pickSubs.set(roundId, { mode: 'mine', unsub });
        }
      }
    };

    const unsubMeta = onValue(
      this._ref(`${clean}/meta`),
      (snap) => {
        state.metaLoaded = true;
        state.meta = snap.exists() ? snap.val() : null;
        emit();
      },
      (err) => onError && onError(err)
    );
    const unsubMembers = onValue(
      this._ref(`${clean}/members`),
      (snap) => {
        state.members = snap.exists() ? snap.val() : {};
        emit();
      },
      (err) => onError && onError(err)
    );
    const unsubRounds = onValue(
      this._ref(`${clean}/rounds`),
      (snap) => {
        state.rounds = snap.exists() ? snap.val() : {};
        syncPickSubscriptions();
        emit();
      },
      (err) => onError && onError(err)
    );
    const unsubSubmitted = onValue(
      this._ref(`${clean}/submitted`),
      (snap) => {
        state.submitted = snap.exists() ? snap.val() : {};
        emit();
      },
      (err) => onError && onError(err)
    );

    const teardown = () => {
      unsubMeta();
      unsubMembers();
      unsubRounds();
      unsubSubmitted();
      for (const entry of pickSubs.values()) entry.unsub();
      pickSubs.clear();
    };
    this._activeUnsubs.push(teardown);
    return teardown;
  }

  async updateDraftSlate(code, { draftTitle, draftGames, draftRevealPicks }) {
    const { update } = this.sdk.dbMod;
    const clean = normalizeRoomCode(code);
    const patch = { updatedAt: Date.now() };
    if (typeof draftTitle === 'string') patch.draftTitle = sanitizeTitle(draftTitle);
    if (typeof draftRevealPicks === 'boolean') patch.draftRevealPicks = draftRevealPicks;
    if (Array.isArray(draftGames)) {
      patch.draftGames = draftGames.slice(0, MAX_GAMES_PER_ROUND).map((g) => ({
        tag: sanitizeTag(g.tag || ''),
        teamA: sanitizeTeam(g.teamA || ''),
        teamB: sanitizeTeam(g.teamB || ''),
      }));
    }
    await update(this._ref(`${clean}/meta`), patch);
  }

  async setRoomLocked(code, locked) {
    const { update } = this.sdk.dbMod;
    await update(this._ref(`${normalizeRoomCode(code)}/meta`), {
      locked: Boolean(locked),
      updatedAt: Date.now(),
    });
  }

  async startRound(code, { title = '', games = [], revealPicks = true }) {
    const { get, set, update } = this.sdk.dbMod;
    const clean = normalizeRoomCode(code);
    const check = validateSlateGames(games);
    if (!check.valid) throw new Error(check.error);

    const [metaSnap, membersSnap] = await Promise.all([
      get(this._ref(`${clean}/meta`)),
      get(this._ref(`${clean}/members`)),
    ]);
    if (!metaSnap.exists()) throw new Error('Room not found.');
    const meta = metaSnap.val();
    if (meta.hostUid !== this.uid) throw new Error('Only the host can start a round.');

    const members = membersSnap.exists() ? Object.values(membersSnap.val()) : [];
    if (members.length < 1) throw new Error('Need at least 1 player.');

    const nextNum = (meta.roundCount || 0) + 1;
    const roundId = `r${nextNum}`;
    const now = Date.now();
    const playerSnapshots = {};
    members.forEach((m) => {
      playerSnapshots[m.uid] = {
        uid: m.uid,
        name: m.name,
        colorIndex: Number(m.colorIndex) || 0,
        joinedAt: Number(m.joinedAt) || now,
      };
    });

    await set(this._ref(`${clean}/rounds/${roundId}`), {
      id: roundId,
      number: nextNum,
      title: sanitizeTitle(title),
      revealPicks: Boolean(revealPicks),
      phase: 'predicting',
      startedAt: now,
      games: check.gamesMap,
      playerSnapshots,
    });

    await update(this._ref(`${clean}/meta`), {
      roundCount: nextNum,
      currentRoundId: roundId,
      phase: 'predicting',
      draftTitle: '',
      draftRevealPicks: Boolean(revealPicks),
      draftGames: [{ tag: check.gamesList[0].tag || 'NBA', teamA: '', teamB: '' }],
      updatedAt: now,
    });
  }

  async submitPicks(code, roundId, rawPicks) {
    const { get, set } = this.sdk.dbMod;
    const clean = normalizeRoomCode(code);
    const [roundSnap, memberSnap] = await Promise.all([
      get(this._ref(`${clean}/rounds/${roundId}`)),
      get(this._ref(`${clean}/members/${this.uid}`)),
    ]);
    if (!roundSnap.exists()) throw new Error('Round not found.');
    const round = roundSnap.val();
    if (round.phase !== 'predicting') throw new Error('Predictions are already locked.');
    if (!memberSnap.exists()) throw new Error('You must be in this room to submit predictions.');
    const member = memberSnap.val();
    const check = validatePlayerPicks(round, rawPicks);
    if (!check.valid) throw new Error(check.error);

    await set(this._ref(`${clean}/rounds/${roundId}/playerSnapshots/${this.uid}`), {
      uid: member.uid,
      name: member.name,
      colorIndex: Number(member.colorIndex) || 0,
      joinedAt: Number(member.joinedAt) || Date.now(),
    });
    await set(this._ref(`${clean}/picks/${roundId}/${this.uid}`), check.picks);
    await set(this._ref(`${clean}/submitted/${roundId}/${this.uid}`), Date.now());
  }

  async lockPicks(code, roundId) {
    const { get, set, update } = this.sdk.dbMod;
    const clean = normalizeRoomCode(code);
    const now = Date.now();
    // Ensure every current member is captured in playerSnapshots before locking
    try {
      const [membersSnap, roundSnap] = await Promise.all([
        get(this._ref(`${clean}/members`)),
        get(this._ref(`${clean}/rounds/${roundId}/playerSnapshots`)),
      ]);
      const members = membersSnap.exists() ? membersSnap.val() : {};
      const existing = roundSnap.exists() ? roundSnap.val() : {};
      const writes = Object.values(members)
        .filter((m) => m && !existing[m.uid])
        .map((m) =>
          set(this._ref(`${clean}/rounds/${roundId}/playerSnapshots/${m.uid}`), {
            uid: m.uid,
            name: m.name,
            colorIndex: Number(m.colorIndex) || 0,
            joinedAt: Number(m.joinedAt) || now,
          })
        );
      if (writes.length > 0) await Promise.all(writes);
    } catch {
      // Non-fatal
    }

    await update(this._ref(`${clean}/rounds/${roundId}`), {
      phase: 'scoring',
      lockedAt: now,
    });
    await update(this._ref(`${clean}/meta`), {
      phase: 'scoring',
      locked: true,
      updatedAt: now,
    });
  }

  async unlockPicks(code, roundId) {
    const { get, update } = this.sdk.dbMod;
    const clean = normalizeRoomCode(code);
    const roundSnap = await get(this._ref(`${clean}/rounds/${roundId}`));
    if (!roundSnap.exists()) throw new Error('Round not found.');
    if (roundSnap.val().phase !== 'scoring') {
      throw new Error('Only locked rounds waiting for results can be unlocked.');
    }
    const now = Date.now();
    await update(this._ref(`${clean}/rounds/${roundId}`), {
      phase: 'predicting',
    });
    await update(this._ref(`${clean}/meta`), {
      phase: 'predicting',
      locked: false,
      updatedAt: now,
    });
  }

  async saveActualsAndReveal(code, roundId, rawActuals) {
    const { get, set, update } = this.sdk.dbMod;
    const clean = normalizeRoomCode(code);
    const roundSnap = await get(this._ref(`${clean}/rounds/${roundId}`));
    if (!roundSnap.exists()) throw new Error('Round not found.');
    const round = roundSnap.val();
    if (round.phase !== 'scoring') throw new Error('Lock predictions before publishing results.');
    const check = validateActualResults(round, rawActuals);
    if (!check.valid) throw new Error(check.error);

    const now = Date.now();
    // Write actuals FIRST while phase is 'scoring', then seal & reveal!
    await set(this._ref(`${clean}/rounds/${roundId}/actuals`), check.actuals);
    await update(this._ref(`${clean}/rounds/${roundId}`), {
      phase: 'results',
      revealedAt: now,
    });
    await update(this._ref(`${clean}/meta`), {
      phase: 'results',
      updatedAt: now,
    });
  }

  async updateActuals(code, roundId, rawActuals) {
    const { get, set, update } = this.sdk.dbMod;
    const clean = normalizeRoomCode(code);
    const roundSnap = await get(this._ref(`${clean}/rounds/${roundId}`));
    if (!roundSnap.exists()) throw new Error('Round not found.');
    const round = roundSnap.val();
    if (round.phase !== 'results') throw new Error('Results can only be edited after the round is revealed.');
    const check = validateActualResults(round, rawActuals);
    if (!check.valid) throw new Error(check.error);

    const now = Date.now();
    await set(this._ref(`${clean}/rounds/${roundId}/actuals`), check.actuals);
    await update(this._ref(`${clean}/rounds/${roundId}`), {
      actualsUpdatedAt: now,
    });
    await update(this._ref(`${clean}/meta`), {
      updatedAt: now,
    });
  }

  async returnToLobby(code) {
    const { update } = this.sdk.dbMod;
    await update(this._ref(`${normalizeRoomCode(code)}/meta`), {
      phase: 'lobby',
      locked: false,
      updatedAt: Date.now(),
    });
  }

  async kickMember(code, targetUid) {
    const { remove } = this.sdk.dbMod;
    if (targetUid === this.uid) throw new Error('Cannot remove yourself as host.');
    await remove(this._ref(`${normalizeRoomCode(code)}/members/${targetUid}`));
  }

  async transferHost(code, newHostUid) {
    const { update } = this.sdk.dbMod;
    await update(this._ref(`${normalizeRoomCode(code)}/meta`), {
      hostUid: newHostUid,
      updatedAt: Date.now(),
    });
  }

  async leaveRoom(code) {
    const { get, remove, update } = this.sdk.dbMod;
    const clean = normalizeRoomCode(code);
    const [metaSnap, membersSnap] = await Promise.all([
      get(this._ref(`${clean}/meta`)),
      get(this._ref(`${clean}/members`)),
    ]);
    if (!metaSnap.exists()) return;
    const meta = metaSnap.val();
    const members = membersSnap.exists() ? membersSnap.val() : {};
    const others = Object.values(members).filter((m) => m.uid !== this.uid);

    if (meta.hostUid === this.uid) {
      if (others.length === 0) {
        await remove(this._ref(clean));
        return;
      }
      others.sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
      await update(this._ref(`${clean}/meta`), {
        hostUid: others[0].uid,
        updatedAt: Date.now(),
      });
    }
    await remove(this._ref(`${clean}/members/${this.uid}`));
  }

  async closeRoom(code) {
    const { remove } = this.sdk.dbMod;
    await remove(this._ref(normalizeRoomCode(code)));
  }
}
