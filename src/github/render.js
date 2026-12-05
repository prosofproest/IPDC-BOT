import path from 'node:path';
import { GlobalFonts, createCanvas } from '@napi-rs/canvas';
import { ROOT } from '../ui.js';
import { dayKeyIST } from '../utils/misc.js';

let fontsReady = false;
function fonts() {
  if (fontsReady) return;
  GlobalFonts.registerFromPath(path.join(ROOT, 'assets/fonts/DejaVuSans.ttf'), 'IPDC Sans');
  GlobalFonts.registerFromPath(path.join(ROOT, 'assets/fonts/DejaVuSans-Bold.ttf'), 'IPDC Sans Bold');
  fontsReady = true;
}

const COLORS = ['#161b22', '#0e4429', '#006d32', '#26a641', '#39d353'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

export const levelOf = (n, max) => (n <= 0 ? 0 : max <= 4 ? Math.min(4, n) : Math.min(4, Math.ceil((n / max) * 4)));

/**
 * Build a Sunday-to-Saturday aligned calendar grid for a calendar month ('YYYY-MM').
 * Contains `null` for padding cells outside the month and 'YYYY-MM-DD' strings for every exact day in the month.
 */
export function monthGridDays(monthKey) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(monthKey || ''));
  if (!m) throw new Error(`Invalid month key: ${monthKey}`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const totalWeeks = Math.ceil((firstDow + daysInMonth) / 7);
  const days = new Array(totalWeeks * 7).fill(null);
  for (let day = 1; day <= daysInMonth; day++) {
    days[firstDow + day - 1] = `${m[1]}-${m[2]}-${String(day).padStart(2, '0')}`;
  }
  return {
    month: `${m[1]}-${m[2]}`,
    year,
    monthIndex: month,
    monthName: MONTH_NAMES[month - 1],
    shortMonth: SHORT_MONTHS[month - 1],
    daysInMonth,
    firstDow,
    totalWeeks,
    days,
  };
}

/** Build the list of `weeks`*7 day keys ending today (IST), aligned so each column is a week starting Sunday. */
export function gridDays(weeks, now = new Date()) {
  const end = new Date(`${dayKeyIST(now)}T00:00:00Z`);
  const dow = end.getUTCDay();
  const start = new Date(end.getTime() - ((weeks - 1) * 7 + dow) * 86400000);
  const days = [];
  for (let i = 0; i < weeks * 7; i++) { const d = new Date(start.getTime() + i * 86400000); days.push(d > end ? null : d.toISOString().slice(0, 10)); }
  return days;
}

/**
 * rows: [{ label, sub, total, counts: Map<dateKey,count> }]. Returns a PNG Buffer.
 * Green contribution cells on a dark canvas, one block per member.
 * When `month` ('YYYY-MM') is provided, renders a true Sunday-to-Saturday calendar-month grid.
 */
export function renderHeatmaps(rows, { month = null, weeks = 20, title = null, subtitle = null, note = '' } = {}) {
  fonts();
  const monthInfo = month ? monthGridDays(month) : null;
  const days = monthInfo ? monthInfo.days : gridDays(weeks);
  const cols = monthInfo ? monthInfo.totalWeeks : weeks;

  const cell = monthInfo ? 16 : 12;
  const gap = monthInfo ? 4 : 3;
  const step = cell + gap;
  const labelW = 235;
  const dayAxisW = monthInfo ? 26 : 0;
  const pad = 24;
  const rowH = 7 * step + 28;
  const width = Math.max(monthInfo ? 540 : 0, pad * 2 + labelW + dayAxisW + cols * step + 46);
  const headH = 66;
  const foot = note ? 34 : 18;
  const height = headH + Math.max(1, rows.length) * rowH + foot;

  const c = createCanvas(width, height);
  const g = c.getContext('2d');
  g.fillStyle = '#0d1117';
  g.fillRect(0, 0, width, height);

  const heading = title || (monthInfo ? `${monthInfo.monthName} ${monthInfo.year} — GitHub Contributions` : 'IPDC Contribution Heatmaps');
  const subheading = subtitle || (monthInfo
    ? `${monthInfo.shortMonth} 1–${monthInfo.daysInMonth}, ${monthInfo.year}  |  GitHub profile contributions`
    : 'GitHub profile activity');

  g.fillStyle = '#e6edf3';
  g.font = '20px "IPDC Sans Bold"';
  g.fillText(clip(g, heading, width - pad * 2), pad, 36);
  g.fillStyle = '#8b949e';
  g.font = '12px "IPDC Sans"';
  g.fillText(clip(g, subheading, width - pad * 2), pad, 54);

  let max = 0;
  for (const r of rows) {
    for (const d of days) {
      if (!d) continue;
      max = Math.max(max, r.counts?.get(d) || 0);
    }
  }

  rows.forEach((r, idx) => {
    const y0 = headH + idx * rowH;
    g.fillStyle = idx % 2 ? '#0d1117' : '#10161d';
    g.fillRect(0, y0, width, rowH);

    const exactTotal = monthInfo
      ? days.reduce((sum, d) => sum + (d ? (r.counts?.get(d) || 0) : 0), 0)
      : (r.total ?? days.reduce((sum, d) => sum + (d ? (r.counts?.get(d) || 0) : 0), 0));

    g.fillStyle = '#e6edf3';
    g.font = '15px "IPDC Sans Bold"';
    g.fillText(clip(g, r.label, labelW - 16), pad, y0 + 34);
    g.fillStyle = '#8b949e';
    g.font = '12px "IPDC Sans"';
    g.fillText(clip(g, r.sub || '', labelW - 16), pad, y0 + 54);
    g.fillStyle = '#39d353';
    g.font = '12px "IPDC Sans Bold"';
    g.fillText(`${exactTotal} contribution${exactTotal === 1 ? '' : 's'}`, pad, y0 + 74);

    if (monthInfo) {
      g.fillStyle = '#8b949e';
      g.font = '10px "IPDC Sans"';
      for (let rowi = 0; rowi < 7; rowi++) {
        g.fillText(DOW_LABELS[rowi], pad + labelW, y0 + 14 + rowi * step + 11);
      }
    }

    const gridX = pad + labelW + dayAxisW;
    days.forEach((d, i) => {
      if (!d) return;
      const col = Math.floor(i / 7);
      const rowi = i % 7;
      g.fillStyle = COLORS[levelOf(r.counts?.get(d) || 0, max)];
      g.beginPath();
      g.roundRect(gridX + col * step, y0 + 14 + rowi * step, cell, cell, 3);
      g.fill();
    });
  });

  if (!rows.length) {
    g.fillStyle = '#8b949e';
    g.font = '14px "IPDC Sans"';
    g.fillText('No members with a linked GitHub account yet.', pad, headH + 40);
  }
  if (note) {
    g.fillStyle = '#6e7681';
    g.font = '11px "IPDC Sans"';
    g.fillText(clip(g, note, width - pad * 2), pad, height - 12);
  }
  return c.toBuffer('image/png');
}

function clip(g, text, maxW) {
  if (g.measureText(text).width <= maxW) return text;
  let t = text; while (t.length > 1 && g.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
  return `${t}…`;
}
