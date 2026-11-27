/**
 * Generates a high-resolution mobile-friendly PNG standings card on an offscreen
 * HTML5 <canvas> for "Pick'Em" (works on iOS Safari, Android Chrome, and desktop).
 *
 * Adaptive layout tiers:
 *   - 1–9 players AND <= 4 games ("cards"): Full player cards with per-game pick pills.
 *   - 10–20 players OR 5+ games ("table"):  Clean laser-aligned table (# · PLAYER · RIGHT · DIST).
 *   - 21+ players ("split"):                Top 10 & Bottom 10 compact tables with hidden-count divider.
 */

import {
  computePickemResults,
  formatCompactPick,
  formatOutcomeLabel,
  getAvatarColor,
  getInitials,
} from './engine.js';

export const SHARE_CARD_MAX_PLAYERS = 9;
export const SHARE_CARD_MAX_GAMES = 4;
export const SHARE_COMPACT_MAX = 20;
export const SHARE_SPLIT_COUNT = 10;

const CARD_WIDTH = 1080;
const PAD_X = 64;
const INNER_W = CARD_WIDTH - PAD_X * 2;

const COLORS = {
  canvasTop: '#F5F1E9',
  canvasBottom: '#EAE2D3',
  surface: '#FFFDFA',
  surfaceSoft: '#F6F3EB',
  surfaceGoldTop: '#FFFDF7',
  surfaceGoldBot: '#FBF4E1',
  inset: '#ECE6DA',
  border: 'rgba(26, 25, 23, 0.12)',
  borderGold: 'rgba(169, 113, 12, 0.36)',
  ink1: '#1A1917',
  ink2: '#4F4A43',
  ink3: '#787066',
  primary: '#166A52',
  primarySoft: '#E2F2EC',
  primaryInk: '#0F4B3A',
  accent: '#C94726',
  accentSoft: '#FAEAE4',
  accentInk: '#8F2D14',
  gold: '#A9710C',
  goldSoft: '#F9EED2',
  goldInk: '#6D4704',
  slate: '#2B4D6F',
  slateSoft: '#E6EEF6',
  slateInk: '#1C3954',
};

const FONT_DISPLAY =
  '"Bricolage Grotesque", ui-rounded, "Avenir Next", "SF Pro Rounded", "Segoe UI", system-ui, sans-serif';
const FONT_BODY =
  '"DM Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif';
const FONT_MONO = 'ui-monospace, "SFMono-Regular", Menlo, monospace';

export function selectPickemShareLayout(rows = [], gameCount = 1, revealPicks = true) {
  const total = rows.length;
  if (revealPicks && total <= SHARE_CARD_MAX_PLAYERS && gameCount <= SHARE_CARD_MAX_GAMES) {
    return {
      mode: 'cards',
      label: `${total} player${total === 1 ? '' : 's'} · picks shown`,
      total,
      sections: [{ title: null, rows }],
      omittedCount: 0,
    };
  }
  if (total <= SHARE_COMPACT_MAX) {
    return {
      mode: 'table',
      label: `${total} player${total === 1 ? '' : 's'} · ${revealPicks ? 'standings + picks' : 'scores only'}`,
      total,
      sections: [{ title: null, rows }],
      omittedCount: 0,
    };
  }
  const top = rows.slice(0, SHARE_SPLIT_COUNT);
  const bottom = rows.slice(total - SHARE_SPLIT_COUNT);
  return {
    mode: 'split',
    label: `${total} players · top 10 & bottom 10`,
    total,
    sections: [
      { title: 'TOP 10', rows: top },
      { title: 'BOTTOM 10', rows: bottom },
    ],
    omittedCount: total - SHARE_SPLIT_COUNT * 2,
  };
}

export function buildShareFilename(round) {
  const num = round && round.number ? round.number : 1;
  const slug = String((round && round.title) || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug ? `pickem-r${num}-${slug}.png` : `pickem-round-${num}.png`;
}

function roundedRectPath(ctx, x, y, w, h, radius) {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function fillRoundRect(ctx, x, y, w, h, r, fill, stroke = null, lineWidth = 1.5) {
  roundedRectPath(ctx, x, y, w, h, r);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function truncateText(ctx, text, maxWidth) {
  const s = String(text || '');
  if (ctx.measureText(s).width <= maxWidth) return s;
  const cut = Array.from(s);
  while (cut.length > 1 && ctx.measureText(`${cut.join('')}…`).width > maxWidth) {
    cut.pop();
  }
  return `${cut.join('').trimEnd()}…`;
}

function drawPill(ctx, x, y, text, { bg, fg, border = null, font, height = 36, padX = 14 }) {
  ctx.font = font;
  const tw = ctx.measureText(text).width;
  const w = Math.ceil(tw + padX * 2);
  fillRoundRect(ctx, x, y, w, height, height / 2, bg, border, 1.5);
  ctx.fillStyle = fg;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(text, x + padX, y + height / 2 + 1);
  return w;
}

function drawBrandMark(ctx, x, y, size) {
  fillRoundRect(ctx, x, y, size, size, Math.round(size * 0.28), COLORS.primary);
  ctx.strokeStyle = '#FFFDFA';
  ctx.lineWidth = Math.max(3, size * 0.11);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(x + size * 0.24, y + size * 0.53);
  ctx.lineTo(x + size * 0.43, y + size * 0.72);
  ctx.lineTo(x + size * 0.77, y + size * 0.31);
  ctx.stroke();
}

function drawAvatar(ctx, x, y, size, name, colorIndex) {
  const pal = getAvatarColor(colorIndex);
  fillRoundRect(ctx, x, y, size, size, Math.round(size * 0.30), pal.bg);
  ctx.fillStyle = pal.fg;
  ctx.font = `700 ${Math.round(size * 0.40)}px ${FONT_DISPLAY}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(getInitials(name), x + size / 2, y + size / 2 + 1);
}

/**
 * Lays out pill items into wrapped horizontal rows so we can pre-measure height accurately.
 */
function layoutFlowPills(ctx, items, maxWidth, gapX = 10, gapY = 10, pillH = 38) {
  const rows = [];
  let curRow = [];
  let curW = 0;

  for (const item of items) {
    const w = Math.min(maxWidth, item.width);
    if (curRow.length > 0 && curW + gapX + w > maxWidth) {
      rows.push(curRow);
      curRow = [{ ...item, width: w }];
      curW = w;
    } else {
      curRow.push({ ...item, width: w });
      curW = curRow.length === 1 ? w : curW + gapX + w;
    }
  }
  if (curRow.length > 0) rows.push(curRow);
  const totalH = rows.length > 0 ? rows.length * pillH + (rows.length - 1) * gapY : 0;
  return { rows, totalH, pillH, gapX, gapY };
}

function measureActualPill(ctx, game, actual) {
  const tagTxt = game.tag || 'GAME';
  const outTxt = formatOutcomeLabel(game, actual);
  ctx.font = `800 15px ${FONT_MONO}`;
  const tagW = Math.ceil(ctx.measureText(tagTxt).width + 16);
  ctx.font = `700 19px ${FONT_DISPLAY}`;
  const outW = Math.ceil(ctx.measureText(outTxt).width);
  return {
    game,
    actual,
    tagTxt,
    outTxt,
    tagW,
    width: 12 + tagW + 10 + outW + 14,
  };
}

function drawActualPill(ctx, x, y, h, item) {
  const isVoid = item.actual && item.actual.winner === 'VOID';
  fillRoundRect(
    ctx,
    x,
    y,
    item.width,
    h,
    12,
    isVoid ? COLORS.inset : COLORS.surfaceSoft,
    COLORS.border,
    1.5
  );
  fillRoundRect(ctx, x + 8, y + (h - 24) / 2, item.tagW, 24, 6, COLORS.slateSoft);
  ctx.font = `800 14px ${FONT_MONO}`;
  ctx.fillStyle = COLORS.slateInk;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(item.tagTxt, x + 8 + item.tagW / 2, y + h / 2 + 0.5);

  ctx.font = `700 19px ${FONT_DISPLAY}`;
  ctx.fillStyle = isVoid ? COLORS.ink3 : COLORS.ink1;
  ctx.textAlign = 'left';
  ctx.fillText(item.outTxt, x + 8 + item.tagW + 10, y + h / 2 + 1);
}

function measurePickBadge(ctx, detail) {
  const mark = detail.exact ? '★' : detail.correct ? '✓' : '✗';
  const pickStr = formatCompactPick(detail, detail.pick);
  const text = `${mark} ${pickStr}`;
  ctx.font = `600 18px ${FONT_BODY}`;
  return {
    detail,
    text,
    width: Math.ceil(ctx.measureText(text).width + 24),
  };
}

function buildCompactPicksLine(row) {
  if (!row || !row.submitted) return '';
  return row.details
    .filter((d) => !d.voided && d.pick)
    .map((d) => formatCompactPick(d, d.pick))
    .join(', ');
}

function drawPlayerCard(ctx, y, row, cardH, pickLayout) {
  const isTop = row.rank === 1 && row.submitted;
  const pad = 26;

  ctx.save();
  ctx.shadowColor = 'rgba(26, 25, 23, 0.055)';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 4;
  let fill = COLORS.surface;
  if (isTop) {
    const grad = ctx.createLinearGradient(0, y, 0, y + cardH);
    grad.addColorStop(0, COLORS.surfaceGoldTop);
    grad.addColorStop(1, COLORS.surfaceGoldBot);
    fill = grad;
  }
  fillRoundRect(ctx, PAD_X, y, INNER_W, cardH, 24, fill, isTop ? COLORS.borderGold : COLORS.border, 2);
  ctx.restore();

  const topY = y + 22;
  const badgeSize = 50;
  fillRoundRect(
    ctx,
    PAD_X + pad,
    topY,
    badgeSize,
    badgeSize,
    14,
    isTop ? COLORS.goldSoft : COLORS.inset
  );
  ctx.font = `800 23px ${FONT_DISPLAY}`;
  ctx.fillStyle = isTop ? COLORS.goldInk : COLORS.ink2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(row.rank !== null ? `#${row.rank}` : '—', PAD_X + pad + badgeSize / 2, topY + badgeSize / 2 + 1);

  const avX = PAD_X + pad + badgeSize + 16;
  drawAvatar(ctx, avX, topY, badgeSize, row.name, row.colorIndex);

  const rightX = PAD_X + INNER_W - pad;
  if (row.submitted) {
    // Two crisp right-aligned metrics: CORRECT + DIST
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';

    ctx.font = `800 32px ${FONT_DISPLAY}`;
    ctx.fillStyle = COLORS.slate;
    ctx.fillText(String(row.totalDistance), rightX, topY + 32);
    ctx.font = `600 16px ${FONT_BODY}`;
    ctx.fillStyle = COLORS.ink3;
    ctx.fillText(row.totalDistance === 1 ? 'pt off' : 'pts off', rightX, topY + 51);

    const scoreX = rightX - 110;
    ctx.font = `800 38px ${FONT_DISPLAY}`;
    ctx.fillStyle = COLORS.ink1;
    ctx.fillText(`${row.correctCount}/${row.scoredCount}`, scoreX, topY + 34);
    ctx.font = `600 16px ${FONT_BODY}`;
    ctx.fillStyle = COLORS.ink3;
    ctx.fillText('correct', scoreX, topY + 51);
  } else {
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.font = `600 20px ${FONT_BODY}`;
    ctx.fillStyle = COLORS.ink3;
    ctx.fillText('Did not submit', rightX, topY + badgeSize / 2);
  }

  const nameX = avX + badgeSize + 16;
  const maxNameW = INNER_W - (nameX - PAD_X) - pad - 245;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = `700 29px ${FONT_DISPLAY}`;
  ctx.fillStyle = COLORS.ink1;
  ctx.fillText(truncateText(ctx, row.name, maxNameW), nameX, topY + badgeSize / 2);

  // Per-game pick pills row(s)
  if (row.submitted && pickLayout && pickLayout.rows.length > 0) {
    const divY = topY + badgeSize + 16;
    ctx.fillStyle = 'rgba(26, 25, 23, 0.08)';
    ctx.fillRect(PAD_X + pad, divY, INNER_W - pad * 2, 1.5);

    let py = divY + 14;
    pickLayout.rows.forEach((pRow) => {
      let px = PAD_X + pad;
      pRow.forEach((item) => {
        const d = item.detail;
        const bg = d.exact ? COLORS.goldSoft : d.correct ? COLORS.primarySoft : COLORS.surfaceSoft;
        const fg = d.exact ? COLORS.goldInk : d.correct ? COLORS.primaryInk : COLORS.ink2;
        const border = d.exact
          ? COLORS.borderGold
          : d.correct
            ? 'rgba(22, 106, 82, 0.24)'
            : COLORS.border;
        fillRoundRect(ctx, px, py, item.width, pickLayout.pillH, 10, bg, border, 1.5);
        ctx.font = `600 18px ${FONT_BODY}`;
        ctx.fillStyle = fg;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(item.text, px + item.width / 2, py + pickLayout.pillH / 2 + 1);
        px += item.width + pickLayout.gapX;
      });
      py += pickLayout.pillH + pickLayout.gapY;
    });
  }
}

function drawTableRow(ctx, x, y, w, h, row, isLast, showPicksSubline = false) {
  const isTop = row.rank === 1 && row.submitted;
  if (isTop) fillRoundRect(ctx, x + 2, y + 2, w - 4, h - 4, 14, COLORS.surfaceGoldBot);
  const cy = y + h / 2;

  fillRoundRect(ctx, x + 20, cy - 19, 54, 38, 10, isTop ? COLORS.goldSoft : COLORS.inset);
  ctx.font = `800 20px ${FONT_DISPLAY}`;
  ctx.fillStyle = isTop ? COLORS.goldInk : COLORS.ink2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(row.rank !== null ? `#${row.rank}` : '—', x + 47, cy + 1);

  drawAvatar(ctx, x + 88, cy - 19, 38, row.name, row.colorIndex);

  const rightX = x + w - 24;
  const distRightX = rightX;
  const scoreRightX = rightX - 115;

  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  if (row.submitted) {
    ctx.font = `700 24px ${FONT_DISPLAY}`;
    ctx.fillStyle = COLORS.slate;
    ctx.fillText(`${row.totalDistance}`, distRightX, cy + 1);

    ctx.font = `800 28px ${FONT_DISPLAY}`;
    ctx.fillStyle = COLORS.ink1;
    ctx.fillText(`${row.correctCount}/${row.scoredCount}`, scoreRightX, cy + 1);
  } else {
    ctx.font = `600 20px ${FONT_BODY}`;
    ctx.fillStyle = COLORS.ink3;
    ctx.fillText('—', distRightX, cy + 1);
    ctx.fillText('—', scoreRightX, cy + 1);
  }

  const nameX = x + 142;
  const maxNameW = w - (nameX - x) - 245;
  const picksText = showPicksSubline ? buildCompactPicksLine(row) : '';

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  if (picksText) {
    ctx.font = `700 24px ${FONT_DISPLAY}`;
    ctx.fillStyle = COLORS.ink1;
    ctx.fillText(truncateText(ctx, row.name, maxNameW), nameX, cy - 12);

    ctx.font = `500 16px ${FONT_BODY}`;
    ctx.fillStyle = COLORS.ink3;
    ctx.fillText(truncateText(ctx, picksText, maxNameW), nameX, cy + 15);
  } else {
    ctx.font = `700 25px ${FONT_DISPLAY}`;
    ctx.fillStyle = row.submitted ? COLORS.ink1 : COLORS.ink3;
    ctx.fillText(truncateText(ctx, row.name, maxNameW), nameX, cy + 1);
  }

  if (!isLast) {
    ctx.fillStyle = 'rgba(26, 25, 23, 0.08)';
    ctx.fillRect(x + 20, y + h - 1, w - 40, 1.5);
  }
}

export async function renderPickemShareImage(round, picksByPlayer = {}) {
  if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
    try {
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 900))]);
    } catch {
      // Non-fatal
    }
  }

  const results = computePickemResults(round, picksByPlayer);
  const revealPicks = results.revealPicks;
  const layout = selectPickemShareLayout(results.rows, results.games.length, revealPicks);

  const scratch = document.createElement('canvas');
  const sctx = scratch.getContext('2d');

  // Pre-measure actual outcomes pill strip inside hero card
  const actualItems = results.games.map((g) =>
    measureActualPill(sctx, g, round.actuals && round.actuals[g.id])
  );
  const actualsFlow = layoutFlowPills(sctx, actualItems, INNER_W - 72, 10, 10, 42);

  // Pre-measure per-player pick badges for 'cards' mode
  const cardLayouts = new Map();
  if (layout.mode === 'cards') {
    results.rows.forEach((row) => {
      if (!row.submitted) {
        cardLayouts.set(row.uid, { cardH: 94, pickFlow: null });
        return;
      }
      const scoredDetails = row.details.filter((d) => d.scored);
      const badges = scoredDetails.map((d) => measurePickBadge(sctx, d));
      const pickFlow = layoutFlowPills(sctx, badges, INNER_W - 52, 8, 8, 36);
      const cardH = 22 + 50 + (pickFlow.totalH > 0 ? 16 + 14 + pickFlow.totalH + 22 : 22);
      cardLayouts.set(row.uid, { cardH, pickFlow });
    });
  }

  const headerTopPad = 56;
  const brandRowH = 58;
  const heroTitle = round.title || `Round ${round.number} Standings`;
  const heroCardH = 34 + 34 + 14 + 60 + 18 + actualsFlow.totalH + 24 + 30 + 26;

  const displayAwards = results.awards.slice(0, 3);
  const awardsH = displayAwards.length > 0 ? 114 : 0;
  const awardsGap = displayAwards.length > 0 ? 22 : 0;

  const legendH = 42;
  const CARD_GAP = 14;
  const TABLE_HEAD_H = 48;
  const TABLE_ROW_H = revealPicks ? 80 : 64;

  let bodyH = 0;
  if (layout.mode === 'cards') {
    const rows = layout.sections[0].rows;
    rows.forEach((r, idx) => {
      bodyH += cardLayouts.get(r.uid).cardH + (idx < rows.length - 1 ? CARD_GAP : 0);
    });
  } else if (layout.mode === 'table') {
    bodyH = TABLE_HEAD_H + layout.sections[0].rows.length * TABLE_ROW_H + 10;
  } else {
    const topN = layout.sections[0].rows.length;
    const botN = layout.sections[1].rows.length;
    bodyH =
      (TABLE_HEAD_H + topN * TABLE_ROW_H + 10) +
      62 +
      (TABLE_HEAD_H + botN * TABLE_ROW_H + 10);
  }

  const footerH = 84;
  const totalHeight = Math.ceil(
    headerTopPad + brandRowH + 24 + heroCardH + awardsGap + awardsH + 26 + legendH + 14 + bodyH + footerH
  );

  const canvas = document.createElement('canvas');
  canvas.width = CARD_WIDTH;
  canvas.height = totalHeight;
  const ctx = canvas.getContext('2d');

  // 1. Warm tactile paper backdrop
  const bgGrad = ctx.createLinearGradient(0, 0, 0, totalHeight);
  bgGrad.addColorStop(0, COLORS.canvasTop);
  bgGrad.addColorStop(1, COLORS.canvasBottom);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, CARD_WIDTH, totalHeight);

  const washA = ctx.createRadialGradient(140, 120, 10, 140, 120, 620);
  washA.addColorStop(0, 'rgba(22, 106, 82, 0.095)');
  washA.addColorStop(1, 'rgba(22, 106, 82, 0)');
  ctx.fillStyle = washA;
  ctx.fillRect(0, 0, CARD_WIDTH, totalHeight);

  const washB = ctx.createRadialGradient(CARD_WIDTH - 80, totalHeight - 160, 10, CARD_WIDTH - 80, totalHeight - 160, 560);
  washB.addColorStop(0, 'rgba(43, 77, 111, 0.08)');
  washB.addColorStop(1, 'rgba(43, 77, 111, 0)');
  ctx.fillStyle = washB;
  ctx.fillRect(0, 0, CARD_WIDTH, totalHeight);

  let y = headerTopPad;

  // 2. Brand header (no room code!)
  drawBrandMark(ctx, PAD_X, y + 5, 48);
  ctx.font = `800 32px ${FONT_DISPLAY}`;
  ctx.fillStyle = COLORS.ink1;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('Pick’Em', PAD_X + 62, y + 30);

  const ts = round.revealedAt || round.startedAt || Date.now();
  let dateLabel = '';
  try {
    dateLabel = new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    dateLabel = '';
  }
  if (dateLabel) {
    ctx.font = `600 21px ${FONT_BODY}`;
    ctx.fillStyle = COLORS.ink3;
    ctx.textAlign = 'right';
    ctx.fillText(dateLabel, PAD_X + INNER_W, y + 30);
  }

  y += brandRowH + 24;

  // 3. Hero Card with Slate Title & Real Game Outcomes
  ctx.save();
  ctx.shadowColor = 'rgba(26, 25, 23, 0.07)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 8;
  fillRoundRect(ctx, PAD_X, y, INNER_W, heroCardH, 28, COLORS.surface, COLORS.border, 2);
  ctx.restore();

  const hx = PAD_X + 36;
  let hy = y + 34;

  ctx.font = `700 19px ${FONT_BODY}`;
  ctx.fillStyle = COLORS.ink3;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(
    `ROUND ${round.number}  ·  ${results.games.length} GAME${results.games.length === 1 ? '' : 'S'}  ·  ${results.submittedCount} OF ${results.eligibleCount} SUBMITTED`,
    hx,
    hy + 17
  );

  hy += 34 + 14;
  ctx.font = `800 48px ${FONT_DISPLAY}`;
  ctx.fillStyle = COLORS.ink1;
  ctx.textBaseline = 'top';
  ctx.fillText(truncateText(ctx, heroTitle, INNER_W - 72), hx, hy);

  hy += 60 + 18;
  // Render actual outcome pills
  actualsFlow.rows.forEach((aRow, rIdx) => {
    let ax = hx;
    aRow.forEach((item) => {
      drawActualPill(ctx, ax, hy, actualsFlow.pillH, item);
      ax += item.width + actualsFlow.gapX;
    });
    hy += actualsFlow.pillH + (rIdx < actualsFlow.rows.length - 1 ? actualsFlow.gapY : 0);
  });

  hy += 24;
  const subParts = ['Ranked by correct picks', 'Tie-breaker: total margin distance'];
  if (!revealPicks) subParts.push('Individual picks hidden');
  if (layout.mode === 'split') subParts.push('Top 10 & bottom 10');
  ctx.font = `500 19px ${FONT_BODY}`;
  ctx.fillStyle = COLORS.ink3;
  ctx.textBaseline = 'middle';
  ctx.fillText(subParts.join('  ·  '), hx, hy + 15);

  y += heroCardH;

  // 4. Awards strip
  if (displayAwards.length > 0) {
    y += awardsGap;
    const gap = 16;
    const cardW = (INNER_W - gap * (displayAwards.length - 1)) / displayAwards.length;
    displayAwards.forEach((a, i) => {
      const ax = PAD_X + i * (cardW + gap);
      fillRoundRect(ctx, ax, y, cardW, awardsH, 20, COLORS.surface, COLORS.border, 1.5);
      const tone =
        a.tone === 'gold' ? COLORS.gold : a.tone === 'emerald' ? COLORS.primary : COLORS.accent;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.font = `700 16px ${FONT_BODY}`;
      ctx.fillStyle = tone;
      ctx.fillText(a.label.toUpperCase(), ax + 22, y + 20);

      ctx.font = `700 25px ${FONT_DISPLAY}`;
      ctx.fillStyle = COLORS.ink1;
      ctx.fillText(truncateText(ctx, a.names, cardW - 44), ax + 22, y + 46);

      ctx.font = `500 18px ${FONT_BODY}`;
      ctx.fillStyle = COLORS.ink2;
      ctx.fillText(truncateText(ctx, a.detail, cardW - 44), ax + 22, y + 78);
    });
    y += awardsH;
  }

  // 5. Section Header
  y += 26;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = `800 27px ${FONT_DISPLAY}`;
  ctx.fillStyle = COLORS.ink1;
  ctx.fillText(
    layout.mode === 'split' ? 'Top 10 & Bottom 10' : 'Final Standings',
    PAD_X + 4,
    y + legendH / 2
  );
  ctx.textAlign = 'right';
  ctx.font = `600 18px ${FONT_BODY}`;
  ctx.fillStyle = COLORS.ink3;
  ctx.fillText(
    `${results.rows.length} player${results.rows.length === 1 ? '' : 's'}`,
    PAD_X + INNER_W - 4,
    y + legendH / 2
  );

  y += legendH + 14;

  // 6. Ranked Players Body
  if (layout.mode === 'cards') {
    const rows = layout.sections[0].rows;
    rows.forEach((row, idx) => {
      const info = cardLayouts.get(row.uid);
      drawPlayerCard(ctx, y, row, info.cardH, info.pickFlow);
      y += info.cardH + (idx < rows.length - 1 ? CARD_GAP : 0);
    });
  } else {
    layout.sections.forEach((sec, sIdx) => {
      const boxH = TABLE_HEAD_H + sec.rows.length * TABLE_ROW_H + 10;
      ctx.save();
      ctx.shadowColor = 'rgba(26, 25, 23, 0.055)';
      ctx.shadowBlur = 18;
      ctx.shadowOffsetY = 5;
      fillRoundRect(ctx, PAD_X, y, INNER_W, boxH, 24, COLORS.surface, COLORS.border, 2);
      ctx.restore();

      ctx.fillStyle = COLORS.surfaceSoft;
      roundedRectPath(ctx, PAD_X + 1, y + 1, INNER_W - 2, TABLE_HEAD_H, 22);
      ctx.fill();
      ctx.fillRect(PAD_X + 1, y + TABLE_HEAD_H - 18, INNER_W - 2, 18);
      ctx.fillStyle = 'rgba(26, 25, 23, 0.08)';
      ctx.fillRect(PAD_X + 1, y + TABLE_HEAD_H, INNER_W - 2, 1.5);

      ctx.font = `700 16px ${FONT_BODY}`;
      ctx.fillStyle = COLORS.ink3;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText(sec.title ? `${sec.title} · PLAYER` : 'PLAYER', PAD_X + 24, y + TABLE_HEAD_H / 2);

      const hdrRightX = PAD_X + INNER_W - 24;
      ctx.textAlign = 'right';
      ctx.fillText('CORRECT', hdrRightX - 115, y + TABLE_HEAD_H / 2);
      ctx.fillText('PTS OFF', hdrRightX, y + TABLE_HEAD_H / 2);

      let ry = y + TABLE_HEAD_H + 5;
      sec.rows.forEach((row, rIdx) => {
        drawTableRow(ctx, PAD_X, ry, INNER_W, TABLE_ROW_H, row, rIdx === sec.rows.length - 1, revealPicks);
        ry += TABLE_ROW_H;
      });
      y += boxH;

      if (sIdx === 0 && layout.mode === 'split') {
        const divY = y + 31;
        ctx.strokeStyle = 'rgba(26, 25, 23, 0.18)';
        ctx.lineWidth = 2;
        ctx.setLineDash([7, 7]);
        ctx.beginPath();
        ctx.moveTo(PAD_X + 40, divY);
        ctx.lineTo(PAD_X + INNER_W - 40, divY);
        ctx.stroke();
        ctx.setLineDash([]);

        const midTxt = `${layout.omittedCount} middle player${layout.omittedCount === 1 ? '' : 's'} hidden`;
        ctx.font = `700 18px ${FONT_BODY}`;
        const mw = Math.ceil(ctx.measureText(midTxt).width + 34);
        drawPill(ctx, (CARD_WIDTH - mw) / 2, divY - 17, midTxt, {
          bg: COLORS.canvasBottom,
          fg: COLORS.ink2,
          border: COLORS.border,
          font: `700 18px ${FONT_BODY}`,
          height: 34,
          padX: 17,
        });
        y += 62;
      }
    });
  }

  // 7. Clean footer
  ctx.font = `600 19px ${FONT_BODY}`;
  ctx.fillStyle = COLORS.ink3;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Pick’Em  ·  Secret Matchup Predictions', CARD_WIDTH / 2, totalHeight - footerH / 2);

  const dataUrl = canvas.toDataURL('image/png');
  const blob = await new Promise((resolve) => {
    if (canvas.toBlob) canvas.toBlob((b) => resolve(b), 'image/png');
    else resolve(null);
  });
  const filename = buildShareFilename(round);
  let file = null;
  if (blob && typeof File !== 'undefined') {
    try {
      file = new File([blob], filename, { type: 'image/png' });
    } catch {
      file = null;
    }
  }

  return { dataUrl, blob, file, filename, width: CARD_WIDTH, height: totalHeight, layout, results };
}

export function canNativeShareFile(file) {
  if (!file || typeof navigator === 'undefined') return false;
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false;
  try {
    return Boolean(navigator.canShare({ files: [file] }));
  } catch {
    return false;
  }
}
