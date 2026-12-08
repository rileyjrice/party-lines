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
  // Lean color: grey at even, full party blue or red by a 10-point lean (the same 10-point scale as the map chips)
  const leanStyle = v => {
    if (v === null || Math.abs(v) < 0.05) return "";
    const pct = Math.round(Math.pow(Math.min(Math.abs(v) / 10, 1), 0.85) * 100);
    return ` style="color: color-mix(in srgb, var(--${v < 0 ? "blue" : "red"}) ${pct}%, var(--ink-3))"`;
  };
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

  // Lean strip: blue half for leaning too Democratic, red half for too Republican. Every player is a dot
  // in the color of their lean, stacked where they overlap; yours is larger and labeled "You". The
  // Players' Forecast and the models are triangles in the same stacks (gray, green, purple); hover names them.
  function drawStrip(svg, d) {
    const W = svg.clientWidth;
    if (!W) return;
    const marks = d.others.filter(o => o.lean !== null);
    const ext = Math.max(4, ...d.leans.map(Math.abs), ...marks.map(o => Math.abs(o.lean)));
    const lim = Math.ceil(ext / 2) * 2, pad = 16, R = 3.5, gap = 8;
    const x = v => pad + (v + lim) / (2 * lim) * (W - 2 * pad);
    const side = v => (Math.abs(v) < 0.05 ? "e" : v < 0 ? "d" : "r");
    const bins = {}, dots = d.all.filter(p => p.lean !== null && p.id !== d.me.id).map(p => {
      const k = Math.round(x(p.lean) / gap);
      return { p, cx: x(p.lean), n: (bins[k] = (bins[k] || 0) + 1) - 1, k };
    });
    // the crowd and the models join the same stacks, on top of the players
    const tris = marks.map(o => {
      const k = Math.round(x(o.lean) / gap);
      return { o, cx: x(o.lean), n: (bins[k] = (bins[k] || 0) + 1) - 1, k };
    });
    // you go on top of your own stack, so the "You" label sits directly on your dot with nothing in between
    const mine = d.me.lean === null ? null : (() => {
      const k = Math.round(x(d.me.lean) / gap);
      return { p: d.me, cx: x(d.me.lean), n: (bins[k] = (bins[k] || 0) + 1) - 1 + 0.4, k };
    })();
    const tallest = Math.max(0, ...dots.map(o => o.n), ...tris.map(t => t.n), mine ? mine.n + 2.6 : 0);
    const y = 48 + tallest * gap + 12;                       // the axis
    const H = y + 26;
    svg.setAttribute("height", H);
    let h = `<rect x="${x(-lim)}" y="20" width="${x(0) - x(-lim)}" height="${y - 20}" class="rc-wd"/>` +
      `<rect x="${x(0)}" y="20" width="${x(lim) - x(0)}" height="${y - 20}" class="rc-wr"/>` +
      `<text x="${x(-lim)}" y="12" class="rc-end rc-endd">← Too Democratic</text>` +
      `<text x="${x(lim)}" y="12" text-anchor="end" class="rc-end rc-endr">Too Republican →</text>` +
      `<line x1="${pad}" x2="${W - pad}" y1="${y}" y2="${y}" class="rc-axis"/>` +
      `<line x1="${x(0)}" x2="${x(0)}" y1="20" y2="${y + 4}" class="rc-zero"/>`;
    for (let t = -lim; t <= lim; t += lim / 2) {
      if (t) h += `<line x1="${x(t)}" x2="${x(t)}" y1="${y}" y2="${y + 4}" class="rc-axis"/>`;
      if (W > 420 || t === 0 || Math.abs(t) === lim) h += `<text x="${x(t)}" y="${y + 18}" text-anchor="middle" class="rc-tick">${t === 0 ? "even" : leanText(t)}</text>`;
    }
    const cy = o => y - R - 4 - o.n * gap;
    dots.forEach(o => {
      h += `<circle cx="${o.cx}" cy="${cy(o)}" r="${R}" class="rc-dot rc-${side(o.p.lean)}" data-tip="${esc(o.p.name)} · ${leanText(o.p.lean)}"/>`;
    });
    tris.forEach(t => {
      const c = cy(t);
      h += `<path d="M${t.cx - 6} ${c + 4.5} L${t.cx} ${c - 6} L${t.cx + 6} ${c + 4.5} Z" class="rc-mark mk-${esc(t.o.key)}" data-tip="${esc(t.o.name)} · ${leanText(t.o.lean)}"/>`;
    });
    if (mine) {
      // the label sits above every nearby stack, joined to your dot by a short line, so it can't be read as
      // belonging to a neighbouring dot or triangle
      const c = cy(mine), anchor = mine.cx > W - 30 ? "end" : mine.cx < 30 ? "start" : "middle";
      const near = Math.max(...[-2, -1, 0, 1, 2].map(j => bins[mine.k + j] || 0));
      const ly = Math.max(30, Math.min(c - 20, y - R - 4 - (near - 1) * gap - 16));
      h += `<line x1="${mine.cx}" x2="${mine.cx}" y1="${ly + 3}" y2="${c - 7}" class="rc-youline"/>` +
        `<circle cx="${mine.cx}" cy="${c}" r="6.5" class="rc-me rc-${side(mine.p.lean)}" data-tip="You (${esc(mine.p.name)}) · ${leanText(mine.p.lean)}"/>` +
        `<text x="${mine.cx}" y="${ly}" text-anchor="${anchor}" class="rc-you">You</text>`;
    }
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
        : `Your margins were <b${leanStyle(me.lean)}>${one(Math.abs(me.lean))} points too ${me.lean > 0 ? "Republican" : "Democratic"}</b>, on average. ` +
          (() => {
            // how many of the other players missed in the same direction
            const party = me.lean > 0 ? "Democrats" : "Republicans", same = sameDir - 1, rest = d.leans.length - 1;
            if (same === 0) return `You were the only player who underestimated ${party}.`;
            if (same === rest) return `Like every other player, you underestimated ${party}.`;
            if (same < rest / 2) return `You underestimated ${party}, along with only ${same} of the other ${rest} players.`;
            return `Like ${same} of the other ${rest} players, you underestimated ${party}.`;
          })();
      const tile = (label, big, sub) => `<div class="rc-tile"><span class="rc-label">${label}</span><span class="rc-big">${big}</span><span class="rc-sub">${sub}</span></div>`;
      const vs = d.others.map(o => {
        let closer = 0, n = 0;
        d.races.forEach(x => { const t = o.per[x.st.id]; if (x.mine && x.mine.miss !== null && t && t.miss !== null) { n++; if (x.mine.miss < t.miss - 1e-9) closer++; } });
        return `<tr><th scope="row">${esc(o.name)}</th><td class="num">${o.called}/${d.nRes}</td><td class="num">${o.avg === null ? "—" : one(o.avg)}</td><td class="num"${leanStyle(o.lean)}>${o.lean === null ? "—" : leanText(o.lean)}</td><td class="num">${n ? `${closer}<span class="rc-wide"> of ${n}</span>` : "—"}</td></tr>`;
      }).join("");
      const card = (title, x, body) => x ? `<div class="rc-card"><span class="rc-label">${title}</span><span class="rc-state">${esc(x.st.name)}</span><p>${body}</p></div>` : "";
      const pickVs = x => `You said <b class="${cls(x.st, x.mine.g)}">${fmt(x.st, x.mine.g)}</b>, it was <b class="${cls(x.st, x.r.v)}">${fmt(x.st, x.r.v)}</b>.`;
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
          tile("Partisan lean", me.lean === null ? "—" : `<span${leanStyle(me.lean)}>${leanText(me.lean)}</span>`, "average of your pick minus the result") +
        `</div>` +
        `<div class="rc-sec"><h3>Your lean</h3><p>${leanLine}</p><div class="rc-fig"><svg class="rc-strip" id="rc-strip" role="img" aria-label="Partisan lean of every player, with yours highlighted"></svg><div class="rc-tip" id="rc-tip" hidden></div></div>` +
          `</div>` +
        `<div class="rc-sec"><h3>You versus the crowd and the models</h3><div class="table-wrap"><table class="rc-table"><thead><tr><th></th><th class="num">Winners</th><th class="num">Avg miss</th><th class="num">Lean</th><th class="num"><span class="rc-wide">You were </span>closer</th></tr></thead><tbody>` +
          `<tr class="rc-you"><th scope="row">You</th><td class="num">${me.called}/${d.nRes}</td><td class="num">${me.avg === null ? "—" : one(me.avg)}</td><td class="num"${leanStyle(me.lean)}>${me.lean === null ? "—" : leanText(me.lean)}</td><td class="num"></td></tr>${vs}</tbody></table></div></div>` +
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
      // Tooltip: who a dot is (hover on a computer, tap on a phone)
      const tip = el.querySelector("#rc-tip"), fig = el.querySelector(".rc-fig");
      let on = null;
      const show = e => {
        const t = e.target.closest && e.target.closest("[data-tip]");
        if (on && on !== t) on.classList.remove("hot");
        if (!t) { tip.hidden = true; on = null; return; }
        on = t; t.classList.add("hot");
        tip.textContent = t.dataset.tip;
        tip.hidden = false;
        const f = fig.getBoundingClientRect(), b = t.getBoundingClientRect();
        const left = Math.max(0, Math.min(f.width - tip.offsetWidth, b.left - f.left + b.width / 2 - tip.offsetWidth / 2));
        tip.style.left = left + "px";
        tip.style.top = (b.top - f.top - tip.offsetHeight - 6) + "px";
      };
      svg.addEventListener("pointermove", show);
      svg.addEventListener("pointerdown", show);
      svg.addEventListener("pointerleave", () => { tip.hidden = true; if (on) on.classList.remove("hot"); on = null; });
    });
  };
})();
