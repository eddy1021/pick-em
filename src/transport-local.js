/**
 * Zero-setup Local Multi-Tab Transport for "Pick'Em".
 * Mirrors Firebase security rules strictly: during both `predicting` AND `scoring`,
 * players (including the host!) only receive their OWN picks — other players' picks
 * unlock only once the round reaches `results`.
 */

import {
  AVATAR_COLORS,
  DEMO_BOT_NAMES,
  MAX_GAMES_PER_ROUND,
  MAX_PLAYERS,
  generateBotPicks,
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

const STORAGE_PREFIX = 'pickem:room:';
const UID_SESSION_KEY = 'pickem:tab-uid';
const CHANNEL_NAME = 'pickem-local-sync';

function makeLocalUid() {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return `local_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function clone(obj) {
  return obj ? JSON.parse(JSON.stringify(obj)) : null;
}

function readRawRoom(code) {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${code}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeRawRoom(code, room, channel) {
  if (room === null) {
    localStorage.removeItem(`${STORAGE_PREFIX}${code}`);
  } else {
    localStorage.setItem(`${STORAGE_PREFIX}${code}`, JSON.stringify(room));
  }
  if (channel) {
    try {
      channel.postMessage({ type: 'room-changed', code });
    } catch {
      // Ignore closed channel
    }
  }
}

export class LocalTransport {
  constructor() {
    this.mode = 'local';
    this.supportsBots = true;
    this.uid = null;
    this.channel = null;
    this.listeners = new Map();
    this._onStorage = (e) => {
      if (!e.key || !e.key.startsWith(STORAGE_PREFIX)) return;
      this._emit(e.key.slice(STORAGE_PREFIX.length));
    };
  }

  async init() {
    if (!this.uid) {
      let existing = null;
      try {
        existing = sessionStorage.getItem(UID_SESSION_KEY);
      } catch {
        existing = null;
      }
      if (!existing) {
        existing = makeLocalUid();
        try {
          sessionStorage.setItem(UID_SESSION_KEY, existing);
        } catch {
          // Non-fatal
        }
      }
      this.uid = existing;
    }

    if (!this.channel && typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(CHANNEL_NAME);
      this.channel.onmessage = (event) => {
        if (event.data && event.data.type === 'room-changed' && event.data.code) {
          this._emit(event.data.code);
        }
      };
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !this._listeningStorage) {
      window.addEventListener('storage', this._onStorage);
      this._listeningStorage = true;
    }

    return this.uid;
  }

  getUid() {
    return this.uid;
  }

  dispose() {
    if (this._listeningStorage && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', this._onStorage);
      this._listeningStorage = false;
    }
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
    this.listeners.clear();
  }

  _buildSafeSnapshot(room) {
    if (!room) return { exists: false };
    const rounds = clone(room.rounds || {});
    const maskedPicks = {};
    const rawPicks = room.picks || {};

    for (const [roundId, votersMap] of Object.entries(rawPicks)) {
      const round = rounds[roundId];
      if (!round) continue;
      if (round.phase === 'results') {
        maskedPicks[roundId] = clone(votersMap);
      } else if (votersMap && votersMap[this.uid]) {
        // Seal everyone else's picks during BOTH predicting and scoring (even from the host!)
        maskedPicks[roundId] = { [this.uid]: clone(votersMap[this.uid]) };
      }
    }

    return {
      exists: true,
      meta: clone(room.meta),
      members: clone(room.members || {}),
      rounds,
      submitted: clone(room.submitted || {}),
      picks: maskedPicks,
    };
  }

  _emit(code) {
    const cbs = this.listeners.get(code);
    if (!cbs || cbs.size === 0) return;
    const snap = this._buildSafeSnapshot(readRawRoom(code));
    cbs.forEach((cb) => cb(snap));
  }

  _mutate(code, updater) {
    const clean = normalizeRoomCode(code);
    const room = readRawRoom(clean);
    if (!room) throw new Error('This room no longer exists.');
    const next = updater(clone(room));
    writeRawRoom(clean, next, this.channel);
    this._emit(clean);
    return next;
  }

  async createRoom({ name, colorIndex = 0 }) {
    const cleanName = sanitizeName(name);
    if (!cleanName) throw new Error('Please enter a nickname first.');
    let code = generateRoomCode(6);
    for (let i = 0; i < 10 && readRawRoom(code); i += 1) {
      code = generateRoomCode(6);
    }
    const now = Date.now();
    const safeColor = ((Number(colorIndex) || 0) % AVATAR_COLORS.length + AVATAR_COLORS.length) % AVATAR_COLORS.length;

    const room = {
      meta: {
        code,
        hostUid: this.uid,
        phase: 'lobby',
        currentRoundId: null,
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
      },
      members: {
        [this.uid]: {
          uid: this.uid,
          name: cleanName,
          colorIndex: safeColor,
          joinedAt: now,
        },
      },
      rounds: {},
      submitted: {},
      picks: {},
    };

    writeRawRoom(code, room, this.channel);
    this._emit(code);
    return { code };
  }

  async hasExistingMember(code) {
    const room = readRawRoom(normalizeRoomCode(code));
    return Boolean(room && room.members && room.members[this.uid]);
  }

  async joinRoom({ code, name, colorIndex = 0 }) {
    const cleanCode = normalizeRoomCode(code);
    const room = readRawRoom(cleanCode);
    if (!room) {
      throw new Error(
        `No local room found for "${cleanCode}". Local Demo rooms only exist inside this browser — connect Firebase to play across devices.`
      );
    }
    const already = Boolean(room.members && room.members[this.uid]);
    if (!already && room.meta.hostUid !== this.uid) {
      if (room.meta.phase === 'scoring') {
        throw new Error('Predictions are locked for this round — new players can’t join while waiting for results.');
      }
      if (room.meta.locked) {
        throw new Error('This room is locked by the host right now.');
      }
    }
    if (!already && Object.keys(room.members || {}).length >= MAX_PLAYERS) {
      throw new Error(`This room is full (max ${MAX_PLAYERS} players).`);
    }

    const cleanName = sanitizeName(name);
    if (!cleanName) throw new Error('Please enter a nickname first.');
    const safeColor = ((Number(colorIndex) || 0) % AVATAR_COLORS.length + AVATAR_COLORS.length) % AVATAR_COLORS.length;
    const now = Date.now();

    this._mutate(cleanCode, (r) => {
      const prev = r.members[this.uid];
      const profile = {
        uid: this.uid,
        name: cleanName,
        colorIndex: safeColor,
        joinedAt: prev ? prev.joinedAt : now,
      };
      r.members[this.uid] = profile;
      // Allow players to join anytime during predicting and immediately participate!
      if (r.meta.phase === 'predicting' && r.meta.currentRoundId && r.rounds[r.meta.currentRoundId]) {
        const activeRound = r.rounds[r.meta.currentRoundId];
        if (!activeRound.playerSnapshots) activeRound.playerSnapshots = {};
        activeRound.playerSnapshots[this.uid] = { ...profile };
      }
      r.meta.updatedAt = now;
      return r;
    });
    return { code: cleanCode };
  }

  subscribeRoom(code, onSnapshot) {
    const clean = normalizeRoomCode(code);
    if (!this.listeners.has(clean)) this.listeners.set(clean, new Set());
    this.listeners.get(clean).add(onSnapshot);
    onSnapshot(this._buildSafeSnapshot(readRawRoom(clean)));
    return () => {
      const set = this.listeners.get(clean);
      if (!set) return;
      set.delete(onSnapshot);
      if (set.size === 0) this.listeners.delete(clean);
    };
  }

  async updateDraftSlate(code, { draftTitle, draftGames, draftRevealPicks }) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) return r;
      if (typeof draftTitle === 'string') r.meta.draftTitle = sanitizeTitle(draftTitle);
      if (typeof draftRevealPicks === 'boolean') r.meta.draftRevealPicks = draftRevealPicks;
      if (Array.isArray(draftGames)) {
        r.meta.draftGames = draftGames.slice(0, MAX_GAMES_PER_ROUND).map((g) => ({
          tag: sanitizeTag(g.tag || ''),
          teamA: sanitizeTeam(g.teamA || ''),
          teamB: sanitizeTeam(g.teamB || ''),
        }));
      }
      r.meta.updatedAt = Date.now();
      return r;
    });
  }

  async setRoomLocked(code, locked) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can lock or unlock the room.');
      r.meta.locked = Boolean(locked);
      r.meta.updatedAt = Date.now();
      return r;
    });
  }

  async startRound(code, { title = '', games = [], revealPicks = true }) {
    const check = validateSlateGames(games);
    if (!check.valid) throw new Error(check.error);

    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can start a round.');
      const membersList = Object.values(r.members || {});
      if (membersList.length < 1) throw new Error('Need at least 1 player.');

      const nextNum = (r.meta.roundCount || 0) + 1;
      const roundId = `r${nextNum}`;
      const now = Date.now();
      const playerSnapshots = {};
      membersList.forEach((m) => {
        playerSnapshots[m.uid] = {
          uid: m.uid,
          name: m.name,
          colorIndex: m.colorIndex || 0,
          joinedAt: m.joinedAt || now,
        };
      });

      r.rounds[roundId] = {
        id: roundId,
        number: nextNum,
        title: sanitizeTitle(title),
        revealPicks: Boolean(revealPicks),
        phase: 'predicting',
        startedAt: now,
        games: check.gamesMap,
        playerSnapshots,
      };
      r.submitted[roundId] = {};
      r.picks[roundId] = {};

      r.meta.roundCount = nextNum;
      r.meta.currentRoundId = roundId;
      r.meta.phase = 'predicting';
      r.meta.draftTitle = '';
      r.meta.draftRevealPicks = Boolean(revealPicks);
      r.meta.draftGames = [{ tag: check.gamesList[0].tag || 'NBA', teamA: '', teamB: '' }];
      r.meta.updatedAt = now;
      return r;
    });
  }

  async submitPicks(code, roundId, rawPicks) {
    this._mutate(code, (r) => {
      const round = r.rounds && r.rounds[roundId];
      if (!round) throw new Error('Round not found.');
      if (round.phase !== 'predicting') throw new Error('Predictions are locked for this round.');
      const member = r.members && r.members[this.uid];
      if (!member) {
        throw new Error('You must be in this room to submit predictions.');
      }
      const check = validatePlayerPicks(round, rawPicks);
      if (!check.valid) throw new Error(check.error);

      if (!round.playerSnapshots) round.playerSnapshots = {};
      round.playerSnapshots[this.uid] = {
        uid: member.uid,
        name: member.name,
        colorIndex: member.colorIndex || 0,
        joinedAt: member.joinedAt || Date.now(),
      };
      if (!r.picks[roundId]) r.picks[roundId] = {};
      if (!r.submitted[roundId]) r.submitted[roundId] = {};
      r.picks[roundId][this.uid] = check.picks;
      r.submitted[roundId][this.uid] = Date.now();
      r.meta.updatedAt = Date.now();
      return r;
    });
  }

  async lockPicks(code, roundId) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can lock predictions.');
      const round = r.rounds && r.rounds[roundId];
      if (!round) throw new Error('Round not found.');
      if (round.phase !== 'predicting') return r;
      const now = Date.now();
      // Keep snapshot synced with all current room members + anyone who already submitted
      const subMap = (r.submitted && r.submitted[roundId]) || {};
      const nextSnaps = {};
      Object.values(r.members || {}).forEach((m) => {
        nextSnaps[m.uid] = {
          uid: m.uid,
          name: m.name,
          colorIndex: m.colorIndex || 0,
          joinedAt: m.joinedAt || now,
        };
      });
      Object.keys(subMap).forEach((uid) => {
        if (!nextSnaps[uid] && round.playerSnapshots && round.playerSnapshots[uid]) {
          nextSnaps[uid] = round.playerSnapshots[uid];
        }
      });
      round.playerSnapshots = nextSnaps;
      round.phase = 'scoring';
      round.lockedAt = now;
      r.meta.phase = 'scoring';
      r.meta.locked = true;
      r.meta.updatedAt = now;
      return r;
    });
  }

  async unlockPicks(code, roundId) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can unlock predictions.');
      const round = r.rounds && r.rounds[roundId];
      if (!round) throw new Error('Round not found.');
      if (round.phase !== 'scoring') throw new Error('Only locked rounds waiting for results can be unlocked.');
      const now = Date.now();
      round.phase = 'predicting';
      r.meta.phase = 'predicting';
      r.meta.locked = false;
      r.meta.updatedAt = now;
      return r;
    });
  }

  async saveActualsAndReveal(code, roundId, rawActuals) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can publish results.');
      const round = r.rounds && r.rounds[roundId];
      if (!round) throw new Error('Round not found.');
      if (round.phase !== 'scoring') throw new Error('Lock predictions before entering final scores.');
      const check = validateActualResults(round, rawActuals);
      if (!check.valid) throw new Error(check.error);

      const now = Date.now();
      round.actuals = check.actuals;
      round.phase = 'results';
      round.revealedAt = now;
      r.meta.phase = 'results';
      r.meta.updatedAt = now;
      return r;
    });
  }

  async updateActuals(code, roundId, rawActuals) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can edit game results.');
      const round = r.rounds && r.rounds[roundId];
      if (!round) throw new Error('Round not found.');
      if (round.phase !== 'results') throw new Error('Results can only be edited after the round is revealed.');
      const check = validateActualResults(round, rawActuals);
      if (!check.valid) throw new Error(check.error);

      const now = Date.now();
      round.actuals = check.actuals;
      round.actualsUpdatedAt = now;
      r.meta.updatedAt = now;
      return r;
    });
  }

  async returnToLobby(code) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can start the next round.');
      r.meta.phase = 'lobby';
      r.meta.locked = false;
      r.meta.updatedAt = Date.now();
      return r;
    });
  }

  async kickMember(code, targetUid) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can remove players.');
      if (targetUid === this.uid) throw new Error('Cannot remove yourself as host.');
      delete r.members[targetUid];
      r.meta.updatedAt = Date.now();
      return r;
    });
  }

  async transferHost(code, newHostUid) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can pass host control.');
      if (!r.members[newHostUid]) throw new Error('Player is no longer in the room.');
      if (r.members[newHostUid].isBot) throw new Error('Cannot assign a demo player as host.');
      r.meta.hostUid = newHostUid;
      r.meta.updatedAt = Date.now();
      return r;
    });
  }

  async leaveRoom(code) {
    const clean = normalizeRoomCode(code);
    const room = readRawRoom(clean);
    if (!room) return;
    this._mutate(clean, (r) => {
      delete r.members[this.uid];
      const realRemaining = Object.values(r.members).filter((m) => !m.isBot);
      if (realRemaining.length === 0) return null;
      if (r.meta.hostUid === this.uid) {
        realRemaining.sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
        r.meta.hostUid = realRemaining[0].uid;
      }
      r.meta.updatedAt = Date.now();
      return r;
    });
  }

  async closeRoom(code) {
    const clean = normalizeRoomCode(code);
    const room = readRawRoom(clean);
    if (!room) return;
    if (room.meta.hostUid !== this.uid) throw new Error('Only the host can delete the room.');
    writeRawRoom(clean, null, this.channel);
    this._emit(clean);
  }

  // Local Demo helpers for testing solo
  async addDemoBot(code) {
    this._mutate(code, (r) => {
      if (r.meta.hostUid !== this.uid) throw new Error('Only the host can add demo players.');
      const members = Object.values(r.members || {});
      if (members.length >= MAX_PLAYERS) throw new Error(`Room is full (max ${MAX_PLAYERS}).`);
      const taken = new Set(members.map((m) => m.name.toLowerCase()));
      const baseName =
        DEMO_BOT_NAMES.find((n) => !taken.has(n.toLowerCase())) || `Guest ${members.length + 1}`;
      const botUid = `bot_${Date.now().toString(36)}_${Math.floor(Math.random() * 999)}`;
      const botProfile = {
        uid: botUid,
        name: baseName,
        colorIndex: members.length % AVATAR_COLORS.length,
        joinedAt: Date.now() + members.length,
        isBot: true,
      };
      r.members[botUid] = botProfile;
      if (r.meta.phase === 'predicting' && r.meta.currentRoundId && r.rounds[r.meta.currentRoundId]) {
        const activeRound = r.rounds[r.meta.currentRoundId];
        if (!activeRound.playerSnapshots) activeRound.playerSnapshots = {};
        activeRound.playerSnapshots[botUid] = {
          uid: botProfile.uid,
          name: botProfile.name,
          colorIndex: botProfile.colorIndex,
          joinedAt: botProfile.joinedAt,
        };
      }
      r.meta.updatedAt = Date.now();
      return r;
    });
  }

  async submitDemoBots(code, roundId) {
    let count = 0;
    this._mutate(code, (r) => {
      const round = r.rounds && r.rounds[roundId];
      if (!round || round.phase !== 'predicting') return r;
      if (!r.picks[roundId]) r.picks[roundId] = {};
      if (!r.submitted[roundId]) r.submitted[roundId] = {};
      if (!round.playerSnapshots) round.playerSnapshots = {};
      Object.values(r.members || {}).forEach((m) => {
        if (!m.isBot || r.submitted[roundId][m.uid]) return;
        round.playerSnapshots[m.uid] = {
          uid: m.uid,
          name: m.name,
          colorIndex: m.colorIndex || 0,
          joinedAt: m.joinedAt || Date.now(),
        };
        r.picks[roundId][m.uid] = generateBotPicks(round, m.uid);
        r.submitted[roundId][m.uid] = Date.now();
        count += 1;
      });
      r.meta.updatedAt = Date.now();
      return r;
    });
    return count;
  }
}
