'use strict';
/**
 * AI insight for a set of scored routes.
 * Uses the Claude API when ANTHROPIC_API_KEY is set (Replit Secrets),
 * otherwise (or on any failure) falls back to a rule-based explanation,
 * so the demo never breaks.
 */

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';

const clean = (s, n = 80) =>
  String(s || '')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, n);

function fmtHour(h) {
  const hh = ((Math.floor(h) % 24) + 24) % 24;
  const suffix = hh >= 12 ? 'PM' : 'AM';
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12} ${suffix}`;
}

function ruleBasedInsight({ routes, hour }) {
  const byScore = [...routes].sort((a, b) => b.score - a.score);
  const fastest = [...routes].sort((a, b) => a.durationMin - b.durationMin)[0];
  const best = byScore[0];
  const lines = [];

  if (best.id === fastest.id) {
    lines.push(
      `${best.name} is both the fastest option (${best.durationMin} min) and the highest scoring (${best.score}/100) at ${fmtHour(hour)}.`
    );
  } else {
    const extra = best.durationMin - fastest.durationMin;
    lines.push(
      `${best.name} scores ${best.score}/100 versus ${fastest.score}/100 for the fastest route (${fastest.name}), for ${extra > 0 ? extra + ' extra minute(s)' : 'about the same time'}.`
    );
  }
  if (best.notes && best.notes.length) lines.push(best.notes.slice(0, 2).join(' '));
  if (hour >= 21 || hour < 5) {
    lines.push('It is late: prefer well-lit main roads, keep your phone charged and share your live trip with someone you trust.');
  } else {
    lines.push('Share your live trip with a trusted contact before you set off.');
  }
  lines.push('Scores are indicative only and never a guarantee of safety.');
  return lines.join(' ');
}

async function claudeInsight(payload) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('no key');

  const summary = payload.routes
    .map(
      (r) =>
        `${r.name}: score ${r.score}/100 (${r.label}), ${r.durationMin} min, ${r.distanceKm} km, main-road share ${
          r.mainRoadShare === null ? 'unknown' : r.mainRoadShare + '%'
        }, nearby community reports ${r.breakdown.reportsNearby}, help points (police/pharmacy/shops) nearby ${
          r.breakdown.helpPoints === null ? 'unknown' : r.breakdown.helpPoints
        }, confidence ${r.confidence}`
    )
    .join('\n');

  const prompt =
    `You are the safety assistant inside SafePath, an app that helps women choose safer routes.\n` +
    `Journey: ${clean(payload.from)} -> ${clean(payload.to)}, travelling by ${clean(payload.mode, 10)} around ${fmtHour(payload.hour)}.\n` +
    `Scored route options (heuristic score from time of day, road type, community reports, trip length):\n${summary}\n\n` +
    `Write 3 to 4 short sentences of practical advice: which route to prefer and why, one concrete precaution for this time of day, ` +
    `and an honest note on the limits of the data. Never claim any route is safe or guaranteed. Plain text, no markdown, no emojis.`;

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 350,
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error('claude http ' + res.status);
  const data = await res.json();
  const text = (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join(' ')
    .trim();
  if (!text) throw new Error('empty');
  return text;
}

async function getInsight(payload) {
  try {
    const text = await claudeInsight(payload);
    return { source: 'claude', text };
  } catch (err) {
    if (err.message !== 'no key') console.warn('[insights] falling back:', err.message);
    return { source: 'rules', text: ruleBasedInsight(payload) };
  }
}

module.exports = { getInsight, ruleBasedInsight };
