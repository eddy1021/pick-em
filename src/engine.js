/**
 * Pure deterministic engine for "Pick'Em" — Secret Sports/Matchup Prediction Party Game.
 *
 * Scoring rules:
 *   1. Primary score: number of games where predicted winner matches actual winner.
 *   2. Tie-breaker: sum of signed margin distances across all scored games (lower is better!).
 *      Signed margin from Team A's perspective:
 *        - Team A wins by M -> +M
 *        - Team B wins by M -> -M
 *        - Draw (actual only) -> 0
 *      Distance = |predictedSigned - actualSigned|.
 *        Example: actual = SAS +5 (+5)
 *          - SAS +8 (+8) -> winner correct, distance |8 - 5| = 3
 *          - OKC +3 (-3) -> winner wrong,   distance |-3 - 5| = 8
 *   3. Void / postponed games are excluded from both correct count and distance.
 */

export const MAX_PLAYERS = 30;
export const MAX_GAMES_PER_ROUND = 20;
export const MAX_NAME_LEN = 24;
export const MAX_TAG_LEN = 12;
export const MAX_TEAM_LEN = 20;
export const MAX_TITLE_LEN = 60;
export const MIN_MARGIN = 1;
export const MAX_MARGIN = 999;

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export const AVATAR_COLORS = [
  { bg: '#D6ECE5', fg: '#125542', label: 'Emerald' },
  { bg: '#F4DDD4', fg: '#9A3318', label: 'Terracotta' },
  { bg: '#F4E8C7', fg: '#805709', label: 'Ochre' },
  { bg: '#D7E5F0', fg: '#234C6B', label: 'Slate' },
  { bg: '#F1DBE2', fg: '#842E4C', label: 'Berry' },
  { bg: '#E3E9D3', fg: '#3E5722', label: 'Olive' },
  { bg: '#E8DFD3', fg: '#5B452E', label: 'Umber' },
  { bg: '#D5EBE8', fg: '#1A5757', label: 'Teal' },
];

export const QUICK_TAGS = ['NBA', 'MLB', 'NFL', 'NHL', 'Soccer', 'Tennis', 'UFC', 'Esports'];

export const QUICK_MARGINS = [1, 2, 3, 5, 8, 12];

export const SAMPLE_SLATES = [
  {
    title: 'NBA & MLB Night',
    games: [
      { tag: 'NBA', teamA: 'SAS', teamB: 'OKC' },
      { tag: 'NBA', teamA: 'NYK', teamB: 'CLE' },
      { tag: 'MLB', teamA: 'LAD', teamB: 'NYY' },
    ],
  },
  {
    title: 'NBA Doubleheader',
    games: [
      { tag: 'NBA', teamA: 'SAS', teamB: 'OKC' },
      { tag: 'NBA', teamA: 'NYK', teamB: 'CLE' },
      { tag: 'NBA', teamA: 'BOS', teamB: 'DEN' },
      { tag: 'NBA', teamA: 'LAL', teamB: 'GSW' },
    ],
  },
  {
    title: 'Mixed Sports Slate',
    games: [
      { tag: 'NBA', teamA: 'SAS', teamB: 'OKC' },
      { tag: 'MLB', teamA: 'SD', teamB: 'SF' },
      { tag: 'NFL', teamA: 'KC', teamB: 'BUF' },
      { tag: 'EPL', teamA: 'ARS', teamB: 'MCI' },
    ],
  },
];

export const DEMO_BOT_NAMES = [
  'Mia', 'Leo', 'Sam', 'Jordan', 'Chloe', 'Kai', 'Maya', 'Eli', 'Juno', 'Noah',
  'Ava', 'Lucas', 'Ruby', 'Theo',
];

export function generateRoomCode(length = 6) {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let code = '';
  for (let i = 0; i < length; i += 1) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

export function normalizeRoomCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

export function formatRoomCode(code) {
  const clean = normalizeRoomCode(code);
  if (clean.length <= 3) return clean;
  return `${clean.slice(0, 3)}-${clean.slice(3)}`;
}

export function isValidRoomCode(code) {
  const clean = normalizeRoomCode(code);
  if (clean.length !== 6) return false;
  for (const ch of clean) {
    if (!CODE_ALPHABET.includes(ch)) return false;
  }
  return true;
}

export function sanitizeText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

export function sanitizeName(raw) {
  return sanitizeText(raw, MAX_NAME_LEN);
}

export function sanitizeTag(raw) {
  return sanitizeText(raw, MAX_TAG_LEN);
}

export function sanitizeTeam(raw) {
  return sanitizeText(raw, MAX_TEAM_LEN);
}

export function sanitizeTitle(raw) {
  return sanitizeText(raw, MAX_TITLE_LEN);
}

export function isValidMargin(value, allowZero = false) {
  const min = allowZero ? 0 : MIN_MARGIN;
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= MAX_MARGIN
  );
}

export function getInitials(name) {
  const clean = sanitizeName(name);
  if (!clean) return '?';
  const parts = clean
    .split(' ')
    .map((p) => p.replace(/^[^\p{L}\p{N}]+/u, ''))
    .filter(Boolean);
  if (parts.length >= 2) {
    const a = Array.from(parts[0])[0] || '';
    const b = Array.from(parts[1])[0] || '';
    return (a + b).toUpperCase();
  }
  const chars = Array.from(parts[0] || clean);
  return chars.slice(0, 2).join('').toUpperCase();
}

export function getAvatarColor(colorIndex = 0) {
  const len = AVATAR_COLORS.length;
  const idx = ((Math.floor(Number(colorIndex) || 0) % len) + len) % len;
  return AVATAR_COLORS[idx];
}

/**
 * Returns the ordered array of matchup objects in a round.
 */
export function getOrderedGames(roundOrGames) {
  const gamesMap = roundOrGames && roundOrGames.games ? roundOrGames.games : roundOrGames;
  if (!gamesMap) return [];
  const list = Array.isArray(gamesMap) ? gamesMap : Object.values(gamesMap);
  return list
    .filter((g) => g && g.teamA && g.teamB)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.id).localeCompare(String(b.id)));
}

/**
 * Validates host-configured matchup rows before starting a round.
 */
export function validateSlateGames(rawGames = []) {
  if (!Array.isArray(rawGames) || rawGames.length === 0) {
    return { valid: false, error: 'Add at least 1 matchup to start.' };
  }
  if (rawGames.length > MAX_GAMES_PER_ROUND) {
    return { valid: false, error: `Maximum ${MAX_GAMES_PER_ROUND} matchups per round.` };
  }

  const cleanList = [];
  for (let i = 0; i < rawGames.length; i += 1) {
    const g = rawGames[i] || {};
    const tag = sanitizeTag(g.tag || '');
    const teamA = sanitizeTeam(g.teamA || '');
    const teamB = sanitizeTeam(g.teamB || '');
    if (!teamA || !teamB) {
      return { valid: false, error: `Game #${i + 1} needs both opponents filled in.` };
    }
    if (teamA.toLowerCase() === teamB.toLowerCase()) {
      return { valid: false, error: `Game #${i + 1} has the same team on both sides (${teamA}).` };
    }
    cleanList.push({
      id: `g${i + 1}`,
      order: i,
      tag: tag || 'GAME',
      teamA,
      teamB,
    });
  }

  const gamesMap = {};
  cleanList.forEach((g) => {
    gamesMap[g.id] = g;
  });

  return { valid: true, gamesList: cleanList, gamesMap };
}

/**
 * Validates a player's prediction ballot (winner 'A'|'B' + whole-number margin >= 1 for each game).
 */
export function validatePlayerPicks(round, rawPicks) {
  const games = getOrderedGames(round);
  if (games.length === 0) {
    return { valid: false, error: 'No games in this round.' };
  }
  const cleanPicks = {};
  const missing = [];

  for (const game of games) {
    const entry = rawPicks && rawPicks[game.id];
    const winner = entry && entry.winner;
    const margin = entry && entry.margin;
    if ((winner !== 'A' && winner !== 'B') || !isValidMargin(margin, false)) {
      missing.push(`${game.teamA} vs ${game.teamB}`);
    } else {
      cleanPicks[game.id] = { winner, margin };
    }
  }

  if (missing.length > 0) {
    return {
      valid: false,
      missing,
      error: `Pick a winner and whole-number margin (1+) for ${missing.length} remaining game${missing.length === 1 ? '' : 's'}.`,
    };
  }

  return { valid: true, picks: cleanPicks };
}

/**
 * Validates host-entered actual outcomes for all games in a round.
 * Each game must be one of:
 *   - { winner: 'A' | 'B', margin: integer >= 1 }
 *   - { winner: 'DRAW', margin: 0 }
 *   - { winner: 'VOID', margin: 0 }
 */
export function validateActualResults(round, rawActuals) {
  const games = getOrderedGames(round);
  if (games.length === 0) {
    return { valid: false, error: 'No games in this round.' };
  }
  const cleanActuals = {};
  let missingCount = 0;

  for (const game of games) {
    const entry = rawActuals && rawActuals[game.id];
    const winner = entry && entry.winner;
    const margin = entry && entry.margin;
    if (winner === 'DRAW' || winner === 'VOID') {
      cleanActuals[game.id] = { winner, margin: 0 };
    } else if ((winner === 'A' || winner === 'B') && isValidMargin(margin, false)) {
      cleanActuals[game.id] = { winner, margin };
    } else {
      missingCount += 1;
    }
  }

  if (missingCount > 0) {
    return {
      valid: false,
      missingCount,
      error: `Enter the final result for ${missingCount} remaining game${missingCount === 1 ? '' : 's'}.`,
    };
  }

  return { valid: true, actuals: cleanActuals };
}

/**
 * Converts a pick or actual outcome into a signed margin from Team A's perspective.
 * Team A wins by M -> +M; Team B wins by M -> -M; DRAW -> 0; VOID -> null.
 */
export function toSignedMargin(entry) {
  if (!entry) return null;
  if (entry.winner === 'A') return Number(entry.margin);
  if (entry.winner === 'B') return -Number(entry.margin);
  if (entry.winner === 'DRAW') return 0;
  return null;
}

/**
 * Evaluates a single game pick against its actual outcome.
 */
export function scoreSinglePick(pick, actual) {
  if (!actual || actual.winner === 'VOID') {
    return { scored: false, voided: true, correct: false, distance: null };
  }
  if (!pick || (pick.winner !== 'A' && pick.winner !== 'B') || !isValidMargin(pick.margin, false)) {
    return { scored: false, voided: false, missing: true, correct: false, distance: null };
  }
  const predSigned = toSignedMargin(pick);
  const actualSigned = toSignedMargin(actual);
  if (predSigned === null || actualSigned === null) {
    return { scored: false, voided: false, correct: false, distance: null };
  }
  const correct = actual.winner !== 'DRAW' && pick.winner === actual.winner;
  const distance = Math.abs(predSigned - actualSigned);
  return {
    scored: true,
    voided: false,
    correct,
    distance,
    exact: correct && distance === 0,
  };
}

export function formatOutcomeLabel(game, entry) {
  if (!entry) return '—';
  if (entry.winner === 'VOID') return `${game.teamA}–${game.teamB} Void`;
  if (entry.winner === 'DRAW') return `${game.teamA}–${game.teamB} Draw`;
  const team = entry.winner === 'A' ? game.teamA : game.teamB;
  return `${team} +${entry.margin}`;
}

/**
 * Compact pick notation requested for revealed standings (e.g. "SAS(2)", "NYK(7)").
 */
export function formatCompactPick(game, entry) {
  if (!entry || (entry.winner !== 'A' && entry.winner !== 'B')) return '—';
  const team = entry.winner === 'A' ? game.teamA : game.teamB;
  return `${team}(${entry.margin})`;
}

/**
 * Ranks all players in a round:
 *   1. Most correct winners (descending)
 *   2. Lowest total signed margin distance across scored games (ascending)
 *   3. True ties share the same competition rank (#1, #1, #3).
 *   Non-submitters appear at the bottom unranked (rank: null).
 *   When round.revealPicks === false, individual-pick awards are omitted so picks stay private.
 */
export function computePickemResults(round, picksByPlayer = {}) {
  const games = getOrderedGames(round);
  const revealPicks = round ? round.revealPicks !== false : true;
  if (!round || (!round.playerSnapshots && !Object.keys(picksByPlayer || {}).length)) {
    return {
      games: [],
      revealPicks,
      scoredGameCount: 0,
      voidGameCount: 0,
      rows: [],
      submittedCount: 0,
      eligibleCount: 0,
      awards: [],
    };
  }

  const actuals = round.actuals || {};
  const scoredGames = games.filter((g) => actuals[g.id] && actuals[g.id].winner !== 'VOID');
  const voidGameCount = games.length - scoredGames.length;

  const snapMap = { ...(round.playerSnapshots || {}) };
  // Backwards-compatible guard: if a player submitted picks, ensure they appear even if snapshot is missing
  Object.keys(picksByPlayer || {}).forEach((uid) => {
    if (!snapMap[uid]) {
      snapMap[uid] = { uid, name: 'Player', colorIndex: 0, joinedAt: Number.MAX_SAFE_INTEGER };
    }
  });

  const players = Object.values(snapMap)
    .filter((p) => p && (!round.playerIds || round.playerIds[p.uid] || (picksByPlayer && picksByPlayer[p.uid])))
    .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0) || a.name.localeCompare(b.name));

  let submittedCount = 0;

  const rawRows = players.map((player) => {
    const playerPicks = picksByPlayer && picksByPlayer[player.uid];
    const hasSubmitted = Boolean(playerPicks && Object.keys(playerPicks).length > 0);
    if (hasSubmitted) submittedCount += 1;

    let correctCount = 0;
    let totalDistance = 0;
    let exactCount = 0;
    let evaluatedCount = 0;

    const details = games.map((game) => {
      const pick = hasSubmitted ? playerPicks[game.id] || null : null;
      const actual = actuals[game.id] || null;
      const evalRes = scoreSinglePick(pick, actual);
      if (evalRes.scored) {
        evaluatedCount += 1;
        if (evalRes.correct) correctCount += 1;
        if (evalRes.exact) exactCount += 1;
        totalDistance += evalRes.distance;
      }
      return {
        gameId: game.id,
        tag: game.tag,
        teamA: game.teamA,
        teamB: game.teamB,
        pick,
        actual,
        ...evalRes,
      };
    });

    return {
      uid: player.uid,
      name: player.name,
      colorIndex: player.colorIndex || 0,
      submitted: hasSubmitted,
      correctCount: hasSubmitted ? correctCount : null,
      scoredCount: scoredGames.length,
      evaluatedCount,
      totalDistance: hasSubmitted && evaluatedCount > 0 ? totalDistance : hasSubmitted ? 0 : null,
      exactCount: hasSubmitted ? exactCount : 0,
      details,
    };
  });

  // Sort: submitted first -> higher correctCount -> lower totalDistance -> alphabetical
  const sorted = [...rawRows].sort((a, b) => {
    if (a.submitted !== b.submitted) return a.submitted ? -1 : 1;
    if (!a.submitted && !b.submitted) return a.name.localeCompare(b.name);
    if (b.correctCount !== a.correctCount) return b.correctCount - a.correctCount;
    if (a.totalDistance !== b.totalDistance) return a.totalDistance - b.totalDistance;
    return a.name.localeCompare(b.name);
  });

  // Standard competition ranking ("1, 1, 3") on (correctCount, totalDistance)
  let lastKey = null;
  let lastRank = 0;
  const rankedRows = sorted.map((row, idx) => {
    if (!row.submitted) {
      return { ...row, rank: null };
    }
    const key = `${row.correctCount}:${row.totalDistance}`;
    if (key !== lastKey) {
      lastRank = idx + 1;
      lastKey = key;
    }
    return { ...row, rank: lastRank };
  });

  // Compute round superlatives (clean "<N> players tied" when 2+ tie)
  const formatTieTitle = (list) => (list.length === 1 ? list[0].name : `${list.length} players tied`);
  const awards = [];
  const activeRows = rankedRows.filter((r) => r.submitted);

  if (activeRows.length >= 1 && scoredGames.length >= 1) {
    const champs = activeRows.filter((r) => r.rank === 1);
    awards.push({
      id: 'champ',
      label: champs.length > 1 ? 'Co-Champions' : 'Round Winner',
      names: formatTieTitle(champs),
      detail: `${champs[0].correctCount}/${scoredGames.length} right · ${champs[0].totalDistance} off`,
      tone: 'gold',
    });

    // Closest total distance across the slate (if distinct/meaningful)
    const minTotalDist = Math.min(...activeRows.map((r) => r.totalDistance));
    const sharpest = activeRows.filter((r) => r.totalDistance === minTotalDist);
    awards.push({
      id: 'sharpest',
      label: 'Closest Overall',
      names: formatTieTitle(sharpest),
      detail:
        minTotalDist === 0
          ? 'Perfect 0 pts off!'
          : `${minTotalDist} ${minTotalDist === 1 ? 'pt' : 'pts'} total off`,
      tone: 'emerald',
    });

    // Single closest individual game pick (bullseye) & single wildest miss —
    // only shown when host opted to reveal individual picks!
    if (revealPicks) {
      const allPickEvents = [];
      activeRows.forEach((r) => {
        r.details.forEach((d) => {
          if (d.scored) {
            allPickEvents.push({
              uid: r.uid,
              name: r.name,
              gameLabel: `${d.teamA} vs ${d.teamB}`,
              pickText: formatCompactPick(d, d.pick),
              distance: d.distance,
              correct: d.correct,
            });
          }
        });
      });

      if (allPickEvents.length >= 2) {
        const minSingle = Math.min(...allPickEvents.map((e) => e.distance));
        const bestPicks = allPickEvents.filter((e) => e.distance === minSingle);
        const uniqueBestNames = [...new Map(bestPicks.map((e) => [e.uid, e])).values()];
        if (minSingle === 0) {
          awards.push({
            id: 'bullseye',
            label: 'Exact Bullseye',
            names: formatTieTitle(uniqueBestNames),
            detail:
              bestPicks.length === 1
                ? `${bestPicks[0].pickText} (exact!)`
                : `${bestPicks.length} exact margin calls`,
            tone: 'emerald',
          });
        }

        const maxSingle = Math.max(...allPickEvents.map((e) => e.distance));
        if (maxSingle > minSingle) {
          const worstPicks = allPickEvents.filter((e) => e.distance === maxSingle);
          const uniqueWorst = [...new Map(worstPicks.map((e) => [e.uid, e])).values()];
          awards.push({
            id: 'wildest',
            label: 'Wildest Call',
            names: formatTieTitle(uniqueWorst),
            detail:
              worstPicks.length === 1
                ? `${worstPicks[0].pickText} (${maxSingle} ${maxSingle === 1 ? 'pt' : 'pts'} off)`
                : `${maxSingle} ${maxSingle === 1 ? 'pt' : 'pts'} off`,
            tone: 'accent',
          });
        }
      }
    }
  }

  return {
    games,
    revealPicks,
    scoredGameCount: scoredGames.length,
    voidGameCount,
    rows: rankedRows,
    submittedCount,
    eligibleCount: players.length,
    awards: awards.slice(0, 3),
  };
}

/**
 * Generates plain-text standings safe for pasting into group chats.
 */
export function buildShareSummary(round, picksByPlayer = {}) {
  const res = computePickemResults(round, picksByPlayer);
  const title = round.title ? ` — ${round.title}` : '';
  const lines = [`Pick’Em · Round ${round.number}${title}`];

  const actualLine = res.games
    .map((g) => `[${g.tag}] ${formatOutcomeLabel(g, round.actuals && round.actuals[g.id])}`)
    .join(' · ');
  if (actualLine) lines.push(`Final: ${actualLine}`);
  lines.push('');

  res.rows.forEach((row) => {
    if (!row.submitted) {
      lines.push(`— ${row.name}: Did not submit`);
      return;
    }
    const perGame = res.revealPicks
      ? row.details
          .filter((d) => !d.voided)
          .map((d) => `${d.correct ? '✓' : '✗'} ${formatCompactPick(d, d.pick)}`)
          .join(', ')
      : '';
    lines.push(
      `#${row.rank} ${row.name} — ${row.correctCount}/${row.scoredCount} (${row.totalDistance} ${row.totalDistance === 1 ? 'pt' : 'pts'} off)${perGame ? ` · ${perGame}` : ''}`
    );
  });

  return lines.join('\n');
}

/**
 * Generates realistic sports predictions for demo bots.
 */
export function generateBotPicks(round, botUid) {
  const games = getOrderedGames(round);
  const picks = {};
  games.forEach((g, idx) => {
    const tag = (g.tag || '').toUpperCase();
    let maxMargin = 14;
    if (tag.includes('MLB') || tag.includes('NHL') || tag.includes('SOCCER') || tag.includes('EPL')) {
      maxMargin = 4;
    } else if (tag.includes('NFL')) {
      maxMargin = 14;
    } else if (tag.includes('NBA')) {
      maxMargin = 16;
    }
    let hash = 0;
    const seed = `${round.id}:${botUid}:${g.id}:${idx}`;
    for (let i = 0; i < seed.length; i += 1) {
      hash = (hash * 31 + seed.charCodeAt(i)) % 997;
    }
    const winner = (hash + Math.floor(Math.random() * 2)) % 2 === 0 ? 'A' : 'B';
    const margin = 1 + ((hash + Math.floor(Math.random() * maxMargin)) % maxMargin);
    picks[g.id] = { winner, margin };
  });
  return picks;
}
