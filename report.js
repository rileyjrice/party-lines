// PARTY LINES 2026 · archive report card
// A personal recap for whichever player is selected under "Viewing as": rank, partisan lean, how the
// player did against the Players' Forecast and the models, best call, biggest miss, and every race.
// Uses only archive.json (window.PL_archiveData, set by archive.js) and the race list in data.js.
(() => {
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // Same rules as the game: L is negative, R positive; a margin under 0.05 is even
  const signed = p => {
    if (!p || typeof p.pts !== "number") return null;
    const a = Math.abs(p.pts);
    if (a === 0) return 0;
    return p.side === "L" ? -a : p.side === "R" ? a : null;
  };
  const sgn = v => (Math.abs(v) < 0.05 ? 0 : Math.sign(v));
  const one = v => (Math.round(v * 10) / 10).toFixed(1);
  const fmt = (st, v) => v === null || v === undefined ? "—" : Math.abs(v) < 0.05 ? "EVEN" : (v < 0 ? (st.ind ? "I" : "D") : "R") + "+" + one(Math.abs(v));
  const cls = (st, v) => v === null || v === undefined || Math.abs(v) < 0.05 ? "ve" : v < 0 ? (st.ind ? "vi" : "vd") : "vr";
  const ord = n => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
  const median = xs => { const s = xs.slice().sort((a, b) => a - b), k = s.length; return k ? (k % 2 ? s[(k - 1) / 2] : (s[k / 2 - 1] + s[k / 2]) / 2) : null; };
  const leanText = v => Math.abs(v) < 0.05 ? "even" : (v > 0 ? "R+" : "D+") + one(Math.abs(v));

  // One scorer for players, the Players' Forecast and the models
  function score(races, res) {
    let called = 0, missSum = 0, errSum = 0, n = 0;
    const per = {};
    res.forEach(r => {
      const g = signed(races[r.st]);
      if (g === null) return;
      const ok = sgn(g) === r.w;
      if (ok) called++;
      const row = { g, ok, miss: null, err: null };
      if (r.margin) { row.miss = Math.abs(g - r.v); row.err = g - r.v; missSum += row.miss; errSum += row.err; n++; }
      per[r.st] = row;
    });
    return { called, avg: n ? missSum / n : null, lean: n ? errSum / n : null, per };
  }

  function build(a, id) {
    const res = STATES.map(st => {
      const v = signed(a.results.races[st.id]);
      if (v === null) return null;
      return { st: st.id, v, w: sgn(v), margin: !st.winnerOnly };
    }).filter(Boolean);
    const all = a.players.map(p => ({ id: p.id, name: p.name, ...score(p.races || {}, res) }));
    const me = all.find(p => p.id === id);
    if (!me) return null;
    // Players' Forecast: the median of every player's margin, race by race
    const pfRaces = {};
    STATES.forEach(st => {
      const m = median(a.players.map(p => signed((p.races || {})[st.id])).filter(v => v !== null));
      if (m !== null) pfRaces[st.id] = { pts: Math.abs(m), side: m < 0 ? "L" : "R" };
    });
    const others = [{ key: "pf", name: "Players' Forecast", ...score(pfRaces, res) }]
      .concat(a.models.map(m => ({ key: m.id, name: m.name, ...score(m.races || {}, res) })));
    // Ranks with ties: how many players did strictly better, plus one
    const callRank = 1 + all.filter(p => p.called > me.called || (p.called === me.called && p.avg !== null && me.avg !== null && p.avg < me.avg - 1e-9)).length;
    const callTied = all.filter(p => p.id !== me.id && p.called === me.called && Math.abs((p.avg ?? 0) - (me.avg ?? 0)) < 1e-9).length > 0;
    const missRank = me.avg === null ? null : 1 + all.filter(p => p.avg !== null && p.avg < me.avg - 1e-9).length;
    const missTied = me.avg !== null && all.filter(p => p.id !== me.id && p.avg !== null && Math.abs(p.avg - me.avg) < 1e-9).length > 0;
    // Race by race: where this player's miss ranked, and how many players called the winner
    const races = res.map(r => {
      const st = BY_ID[r.st], mine = me.per[r.st];
      const misses = all.map(p => p.per[r.st]).filter(x => x && x.miss !== null).map(x => x.miss);
      const callers = all.filter(p => p.per[r.st]).length;
      const share = callers ? all.filter(p => p.per[r.st] && p.per[r.st].ok).length / callers : 0;
      const rank = mine && mine.miss !== null ? 1 + misses.filter(m => m < mine.miss - 1e-9).length : null;
      return { st, r, mine, rank, of: misses.length, share };
    });
    const scored = races.filter(x => x.mine && x.mine.miss !== null);
    const best = scored.filter(x => x.mine.ok).sort((x, y) => x.mine.miss - y.mine.miss)[0] || null;
    const worst = scored.slice().sort((x, y) => y.mine.miss - x.mine.miss)[0] || null;
    const bold = races.filter(x => x.mine && x.mine.ok && x.share < 0.5).sort((x, y) => x.share - y.share)[0] || null;
    const leans = all.map(p => p.lean).filter(v => v !== null);
    return { a, me, all, others, callRank, callTied, missRank, missTied, races, best, worst, bold, leans, nRes: res.length, nMargin: res.filter(r => r.margin).length };
  }

  // Lean strip: every player as a faint dot, this player large, the crowd and the models marked
  function drawStrip(svg, d) {
    const W = svg.clientWidth;
    if (!W) return;
    const marks = d.others.filter(o => o.lean !== null);
    const ext = Math.max(4, ...d.leans.map(Math.abs), ...marks.map(o => Math.abs(o.lean)));
    const lim = Math.ceil(ext / 2) * 2, pad = 16;
    const x = v => pad + (v + lim) / (2 * lim) * (W - 2 * pad);
    // stack players who land on the same spot so every dot shows
    const bins = {}, dots = d.all.filter(p => p.lean !== null && p.id !== d.me.id).map(p => {
      const k = Math.round(x(p.lean) / 7);
      return { cx: x(p.lean), n: (bins[k] = (bins[k] || 0) + 1) - 1 };
    });
    const top = 14 * marks.length + 8, y = top + 14 + 7 * Math.max(0, ...dots.map(o => o.n)) + 10, H = y + 46;
    svg.setAttribute("height", H);
    let h = `<line x1="${pad}" x2="${W - pad}" y1="${y}" y2="${y}" class="rc-axis"/>`;
    for (let t = -lim; t <= lim; t += lim / 2) {
      h += `<line x1="${x(t)}" x2="${x(t)}" y1="${y - 4}" y2="${y + 4}" class="rc-axis"/>`;
      if (W > 420 || t === 0 || Math.abs(t) === lim) h += `<text x="${x(t)}" y="${y + 20}" text-anchor="middle" class="rc-tick">${t === 0 ? "0" : leanText(t)}</text>`;
    }
    dots.forEach(o => { h += `<circle cx="${o.cx}" cy="${y - 10 - o.n * 7}" r="3" class="rc-dot"/>`; });
    marks.forEach((o, i) => {
      const cx = x(o.lean), ty = 12 + i * 14;
      h += `<line x1="${cx}" x2="${cx}" y1="${ty + 3}" y2="${y}" class="rc-mline"/><text x="${cx}" y="${ty}" text-anchor="${cx > W * 0.7 ? "end" : cx < W * 0.3 ? "start" : "middle"}" class="rc-mlabel">${esc(o.name)}</text>`;
    });
    h += `<circle cx="${x(d.me.lean)}" cy="${y}" r="8" class="rc-me"/>`;
    h += `<text x="${pad}" y="${H - 6}" class="rc-end">← Too Democratic</text><text x="${W - pad}" y="${H - 6}" text-anchor="end" class="rc-end">Too Republican →</text>`;
    svg.innerHTML = h;
  }

  let ro = null;
  window.PL_renderReport = (el, id) => {
    if (!window.PL_archiveData) return;
    window.PL_archiveData.then(a => {
      const d = build(a, id);
      if (!d) { el.innerHTML = `<h2>Report card</h2><p class="panel-lede">Choose a player under Viewing as to see their report card.</p>`; return; }
      const { me } = d, N = d.all.length;
      const sameDir = d.leans.filter(v => Math.sign(v) === Math.sign(me.lean)).length;
      const leanLine = me.lean === null ? "" : Math.abs(me.lean) < 0.05
        ? "Your margins were balanced: no lean toward either party, on average."
        : `Your margins were <b>${one(Math.abs(me.lean))} points too ${me.lean > 0 ? "Republican" : "Democratic"}</b>, on average. ` +
          (me.lean > 0 ? "Democrats beat your margins" : "Republicans beat your margins") +
          `, and ${sameDir === N ? "every player" : `${sameDir} of ${N} players`} leaned the same way.`;
      const tile = (label, big, sub) => `<div class="rc-tile"><span class="rc-label">${label}</span><span class="rc-big">${big}</span><span class="rc-sub">${sub}</span></div>`;
      const vs = d.others.map(o => {
        let closer = 0, n = 0;
        d.races.forEach(x => { const t = o.per[x.st.id]; if (x.mine && x.mine.miss !== null && t && t.miss !== null) { n++; if (x.mine.miss < t.miss - 1e-9) closer++; } });
        return `<tr><th scope="row">${esc(o.name)}</th><td class="num">${o.called}/${d.nRes}</td><td class="num">${o.avg === null ? "—" : one(o.avg)}</td><td class="num">${o.lean === null ? "—" : leanText(o.lean)}</td><td class="num">${n ? `${closer}<span class="rc-wide"> of ${n}</span>` : "—"}</td></tr>`;
      }).join("");
      const card = (title, x, body) => x ? `<div class="rc-card"><span class="rc-label">${title}</span><span class="rc-state">${esc(x.st.name)}</span><p>${body}</p></div>` : "";
      const pickVs = x => `You said <b class="${cls(x.st, x.mine.g)}">${fmt(x.st, x.mine.g)}</b>; it was <b class="${cls(x.st, x.r.v)}">${fmt(x.st, x.r.v)}</b>.`;
      const rows = d.races.map(x => {
        const g = x.mine ? x.mine.g : null;
        const tag = x === d.best ? " rc-good" : x === d.worst ? " rc-bad" : "";
        return `<tr class="${tag.trim()}"><th scope="row">${esc(x.st.name)}</th><td class="num ${cls(x.st, g)}">${fmt(x.st, g)}</td><td class="num ${cls(x.st, x.r.v)}">${fmt(x.st, x.r.v)}</td>` +
          `<td class="num">${x.mine && x.mine.miss !== null ? one(x.mine.miss) : "—"}</td>` +
          `<td class="num">${x.rank ? `${ord(x.rank)}<span class="rc-wide"> of ${x.of}</span>` : x.r.margin ? "—" : "winner<span class=\"rc-wide\"> only</span>"}</td>` +
          `<td class="rc-call">${!x.mine ? "—" : x.mine.ok ? '<span class="rc-yes">✓</span>' : '<span class="rc-no">✗</span>'} <span class="rc-share">${Math.round(x.share * 100)}% called it</span></td></tr>`;
      }).join("");
      el.innerHTML =
        `<h2>Report card</h2>` +
        `<p class="panel-lede">How <b>${esc(me.name)}</b> did in Party Lines 2026. Pick another player under Viewing as to see theirs.</p>` +
        `<div class="rc-tiles">` +
          tile("Winners called", `${me.called}/${d.nRes}`, `${d.callTied ? "T-" : ""}${ord(d.callRank)} of ${N} on the leaderboard`) +
          tile("Average margin miss", me.avg === null ? "—" : `${one(me.avg)} pts`, d.missRank ? `${d.missTied ? "T-" : ""}${ord(d.missRank)} of ${N} on margins` : "") +
          tile("Partisan lean", me.lean === null ? "—" : leanText(me.lean), "average of your pick minus the result") +
        `</div>` +
        `<div class="rc-sec"><h3>Your lean</h3><p>${leanLine}</p><svg class="rc-strip" id="rc-strip" role="img" aria-label="Partisan lean of every player, with yours highlighted"></svg>` +
          `<p class="hint">Each small dot is a player. Your lean is the large ring. Lean is your pick minus the actual margin, averaged over the ${d.nMargin} races with margins (Montana was winner only).</p></div>` +
        `<div class="rc-sec"><h3>You versus the crowd and the models</h3><div class="table-wrap"><table class="rc-table"><thead><tr><th></th><th class="num">Winners</th><th class="num">Avg miss</th><th class="num">Lean</th><th class="num"><span class="rc-wide">You were </span>closer</th></tr></thead><tbody>` +
          `<tr class="rc-you"><th scope="row">You</th><td class="num">${me.called}/${d.nRes}</td><td class="num">${me.avg === null ? "—" : one(me.avg)}</td><td class="num">${me.lean === null ? "—" : leanText(me.lean)}</td><td class="num"></td></tr>${vs}</tbody></table></div></div>` +
        `<div class="rc-cards">` +
          card("Best call", d.best, d.best && `${pickVs(d.best)} Off by ${one(d.best.mine.miss)}, ${d.best.rank === 1 ? "the closest" : ord(d.best.rank) + " closest"} of ${d.best.of}.`) +
          card("Biggest miss", d.worst, d.worst && `${pickVs(d.worst)} Off by ${one(d.worst.mine.miss)}${d.worst.mine.ok ? ", though you still called the winner" : ""}.`) +
          card("Boldest correct call", d.bold, d.bold && `Only ${Math.round(d.bold.share * 100)}% of players called ${esc(d.bold.r.v < 0 ? d.bold.st.L : d.bold.st.R)} the winner, and you did.`) +
        `</div>` +
        `<div class="rc-sec"><h3>Race by race</h3><div class="table-wrap"><table class="rc-table"><thead><tr><th>Race</th><th class="num">Your pick</th><th class="num">Result</th><th class="num">Miss</th><th class="num">Closest<span class="rc-wide"> rank</span></th><th>Call<span class="rc-wide">ed</span></th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
      const svg = el.querySelector("#rc-strip");
      if (ro) ro.disconnect();
      ro = new ResizeObserver(() => drawStrip(svg, d));
      ro.observe(svg);
    });
  };
})();
