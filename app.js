// PARTY LINES 2026 · multi-player app on Supabase.
// Race data, safe seats, state names and map shapes come from data.js.
// The database enforces every rule (membership, sealing, the deadline, admin-only results);
// the UI only mirrors those rules so people aren't offered actions that will be refused.
(function () {
  "use strict";

  // Publishable key: meant to be public. Row-level security in supabase/schema.sql does the protecting.
  const SUPABASE_URL = "https://wcfbdchexoirufbzhtop.supabase.co";
  const SUPABASE_KEY = "sb_publishable_FgUu-Su6ytntUPMz4o-ttQ_mhWb5-Zh";
  // Tue Nov 3, 2026, 6:00 p.m. ET. The server holds the real deadline; this only drives the UI.
  // A player given late entry gets their own later deadline from my_deadline() after sign-in.
  const GAME_DEADLINE = Date.parse("2026-11-03T23:00:00Z");
  let DEADLINE = GAME_DEADLINE;

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { flowType: "implicit", persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });

  const BY_ID = Object.fromEntries(STATES.map(s => [s.id, s]));
  // Sub-leaderboards. Keys match the check constraint on profiles.grp.
  const GROUPS = [
    { key: "polisci", code: "ACAD", name: "Academics", desc: "graduate students and faculty, at any institution", short: "Academics" },
    { key: "undergrad", code: "UWUG", name: "UW Undergrads", desc: "current UW–Madison undergraduate students", short: "UW Undergrads" },
    { key: "friends", code: "F&F", name: "Friends & Family", desc: "Riley's friends and family, and anyone else", short: "Friends & Family" },
  ];
  const GROUP_BY = Object.fromEntries(GROUPS.map(g => [g.key, g]));
  // Model benchmarks: entered by an admin, shown for comparison after picks close, never ranked
  const MODELS = [
    { id: "silver", name: "Silver Bulletin", url: "https://www.natesilver.net/p/nate-silver-2026-midterm-election-senate-model",
      about: "come from FLIPR, an election forecasting model designed by Nate Silver. FLIPR combines polling averages with “fundamentals” like each state's partisan lean, incumbency and fundraising, plus expert race ratings, then simulates the election 40,000 times." },
    { id: "fiftyplusone", name: "FiftyPlusOne", url: "https://fiftyplusone.news/forecast/senate",
      about: "come from an election forecasting model designed by G. Elliott Morris. It combines polling averages with historical “fundamentals” like each state's partisan lean, incumbency and fundraising, plus expert race ratings, then simulates the election 40,000 times." },
  ];
  const modelKey = id => "m_" + id;
  // Senate seats decided before the game: 65 seats not up in 2026 (R 31, D 34 incl. King and Sanders)
  // plus the 19 races outside the game (safe D 9, safe R 10) = D 43, R 41. The 16 game races decide the rest.
  const BASE_D = 34 + Object.values(SAFE).filter(x => x === "D").length;
  const BASE_R = 31 + Object.values(SAFE).filter(x => x === "R").length;

  // ---- state ----
  let session = null, me = null, booted = false, handledUid = undefined;
  let players = [], board = [];
  const docs = { me: emptyDoc(), them: emptyDoc(), results: { picks: {}, final: false, final_at: null } };
  MODELS.forEach(m => { docs[modelKey(m.id)] = { picks: {} }; });
  docs.pf = { picks: {} }; // Players' Forecast: per-race medians shaped like picks
  let pfStats = {};        // per race: { n, left, right, median }
  let entryTarget = "results"; // what an admin is entering on the Results entry tab: "results" or a model id
  let themFor = null;
  const dirty = {}, inflight = {}, again = {}, timers = {};
  let channel = null, refreshT = null, pollT = null;
  let confirmOpen = false, entryError = "";
  // The archive remembers tabs under its own key, so everyone (game-time players included) first lands on the Leaderboard
  const TAB_KEY = window.PL_ARCHIVE ? "pl-tab-archive" : "pl-tab";
  let tab = load(TAB_KEY) || (window.PL_ARCHIVE ? "leaderboard" : "picks");
  let compareId = load("pl-compare");
  let compareView = ["all", "pf", "one"].includes(load("pl-cmpview")) ? load("pl-cmpview") : "all";
  let everyone = []; // every sealed player's picks, for the Everyone view (visible once you've sealed)
  let lbFilter = load("pl-board") || "all";
  if (lbFilter !== "all" && !GROUP_BY[lbFilter]) lbFilter = "all";

  const $ = id => document.getElementById(id);
  function load(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function save(k, v) { try { if (v === null || v === undefined) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} }
  function emptyDoc() { return { picks: {}, sealed: false, sealed_at: null }; }
  function norm(row) {
    const picks = row && row.races && typeof row.races === "object" && !Array.isArray(row.races) ? row.races : {};
    return { picks: JSON.parse(JSON.stringify(picks)), sealed: !!(row && row.sealed), sealed_at: (row && row.sealed_at) || null };
  }
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const uid = () => (session && session.user ? session.user.id : null);
  const isAdmin = () => !!(me && me.is_admin);
  const pastDeadline = () => Date.now() >= DEADLINE;

  // ---- values ----
  function signed(p) {
    if (!p || p.pts === null || p.pts === undefined || p.pts === "" || isNaN(+p.pts)) return null;
    const v = Math.abs(+p.pts);
    if (v === 0) return 0;
    if (p.side !== "L" && p.side !== "R") return null;
    return p.side === "L" ? -v : v;
  }
  const trim = v => String(Math.round(v * 10) / 10);
  function fmt(st, v) {
    if (v === null) return "—";
    if (Math.abs(v) < 0.05) return "EVEN";
    return (v < 0 ? (st.ind ? "I" : "D") : "R") + "+" + trim(Math.abs(v));
  }
  function valClass(st, v) {
    if (v === null || Math.abs(v) < 0.05) return "ve";
    return v < 0 ? (st.ind ? "vi" : "vd") : "vr";
  }
  // Full color at a 10-point margin; DEM and REP end on the safe-seat (wordmark) colors so a +10 pick matches a safe state
  const FULL = 10;
  const NEUTRAL = [158, 163, 174], DEM = [29, 71, 200], IND = [176, 126, 6], REP = [196, 30, 46];
  function chipColor(st, v) {
    const t = Math.pow(Math.min(Math.abs(v) / FULL, 1), 0.85);
    const end = v < 0 ? (st.ind ? IND : DEM) : REP;
    const c = NEUTRAL.map((n, i) => Math.round(n + (end[i] - n) * t));
    const lum = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
    return { bg: `rgb(${c.join(",")})`, fg: lum < 0.55 ? "#FFFFFF" : "#12151D" };
  }
  function entries(key) {
    const out = [];
    for (const st of STATES) { const v = signed(docs[key].picks[st.id]); if (v !== null) out.push({ st, v }); }
    return out;
  }
  // Matches the server's sealing check: a winner and a margin above 0 in every race
  function complete(picks) {
    return STATES.every(st => { const p = picks[st.id]; return p && (p.side === "L" || p.side === "R") && typeof p.pts === "number" && p.pts > 0; });
  }

  // A result is "called" once it has a winner, and scored for margin once it also has a margin.
  // w: -1 Dem/Ind, 1 Rep, 0 even; v: the signed margin, or null while the margin is pending.
  function resultOf(id) {
    const p = docs.results.picks[id], v = signed(p);
    if (v !== null) return { called: true, v, w: Math.abs(v) < 0.05 ? 0 : Math.sign(v) };
    if (p && (p.side === "L" || p.side === "R")) return { called: true, v: null, w: p.side === "L" ? -1 : 1 };
    return { called: false, v: null, w: null };
  }
  const callsIn = () => STATES.map(st => ({ st, ...resultOf(st.id) })).filter(c => c.called);

  // ---- senate balance ----
  function seats(key) {
    let d = BASE_D, i = 0, r = BASE_R, open = 0;
    STATES.forEach(st => {
      // results count as soon as a race is called, before its margin is in
      const v = key === "results" ? resultOf(st.id).w
        : key.startsWith("m_") ? forecastWinner(docs[key].picks[st.id]) // a model may publish a winner without a margin
        : signed(docs[key].picks[st.id]);
      if (v === null || Math.abs(v) < 0.05) open++;
      else if (v > 0) r++;
      else if (st.ind) i++;
      else d++;
    });
    let control;
    if (r >= 50) control = { cls: "r", text: r === 50 ? "R control (VP tiebreak)" : "R control" };
    else if (d >= 51) control = { cls: "d", text: "D control" };
    else if (open) control = { cls: "", text: "Control undecided" };
    else control = { cls: "i", text: "Independents hold the balance" };
    return { d, i, r, open, control };
  }
  function seatText(sc) {
    return `<span class="d">D ${sc.d}</span>${sc.i ? ` · <span class="i">I ${sc.i}</span>` : ""} · <span class="r">R ${sc.r}</span>${sc.open ? ` · ${sc.open} in play` : ""}`;
  }
  function seatBar(sc) {
    const w = n => n + "%";
    return `<div class="sb-track" role="img" aria-label="Senate: ${sc.d} Democrats, ${sc.i} independents, ${sc.r} Republicans, ${sc.open} in play">` +
      `<span class="sb-d" style="width:${w(sc.d)}"></span><span class="sb-i" style="width:${w(sc.i)}"></span><span class="sb-o" style="width:${w(sc.open)}"></span><span class="sb-r" style="width:${w(sc.r)}"></span><i class="sb-mid"></i></div>` +
      `<div class="sb-labels"><span>${seatText(sc)}</span><span class="sb-ctl ${sc.control.cls}">${sc.control.text}</span></div>`;
  }

  const groupOptions = sel => GROUPS.map(g =>
    `<option value="${g.key}"${sel === g.key ? " selected" : ""}>${g.name}${g.desc ? ` (${g.desc})` : ""}</option>`).join("");

  // ---- one-time "check your group" notice for people who joined before the groups changed ----
  function renderGroupCheck() {
    const el = $("grp-check");
    if (!me || me.is_admin || me.grp_confirmed !== false) { el.hidden = true; return; }
    if (!el.hidden && el.contains(document.activeElement)) return; // don't redraw while they're choosing
    el.innerHTML = `<p><strong>The leaderboard groups have been updated.</strong> Make sure you're in the right one:</p>` +
      `<select id="grp-check-sel" aria-label="Your group">${groupOptions(me.grp)}</select>` +
      `<button type="button" class="btn" id="grp-check-ok">Looks good</button><span class="msg error" id="grp-check-msg"></span>`;
    el.hidden = false;
    $("grp-check-ok").onclick = async () => {
      const btn = $("grp-check-ok"), grp = $("grp-check-sel").value;
      btn.disabled = true;
      const { data, error } = await sb.rpc("set_group", { grp });
      if (error || !data || !data.ok) {
        btn.disabled = false;
        $("grp-check-msg").textContent = (data && data.error) || (error && error.message) || "Couldn't save your group.";
        return;
      }
      me.grp = grp;
      me.grp_confirmed = true;
      await refreshLists();
      renderAll();
    };
  }

  // ---- seal reminder banner (shown to players who haven't sealed) ----
  function timeLeft(ms) {
    const m = Math.max(1, Math.ceil(ms / 60000)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
    const part = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
    if (d) return part(d, "day") + (h ? ", " + part(h, "hour") : "");
    if (h) return part(h, "hour") + (mm ? ", " + part(mm, "minute") : "");
    return part(mm, "minute");
  }
  // Once results are marked final, every player sees a thank-you banner in place of the seal reminder
  function finalWhen(iso) {
    try {
      const d = new Date(iso), tz = "America/New_York";
      return d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: tz }) + " at " +
        d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz, timeZoneName: "short" });
    } catch (e) { return ""; }
  }
  function renderBanner() {
    const el = $("seal-banner");
    if (window.PL_ARCHIVE) { el.hidden = true; return; } // the archive message lives in the intro under the logo
    if (me && docs.results.final) {
      const when = docs.results.final_at ? finalWhen(docs.results.final_at) : "";
      el.className = "banner done";
      el.innerHTML = `<p><strong>Thanks for playing Party Lines 2026!</strong> Results are considered "official" as of ${when ? `<b>${when}</b>` : "the time they were marked final"}, though actual margins may shift slightly. See you in 2028!</p>`;
      el.hidden = false;
      return;
    }
    if (!me || docs.me.sealed) { el.hidden = true; return; }
    const filled = STATES.filter(st => { const p = docs.me.picks[st.id]; return p && (p.side === "L" || p.side === "R") && typeof p.pts === "number" && p.pts > 0; }).length;
    const left = DEADLINE - Date.now();
    let html;
    if (left <= 0) {
      html = `<p><strong>Picks closed at 6:00 p.m. ET on Nov 3.</strong> Yours weren't sealed, so they don't count this time.</p>`;
      el.className = "banner closed";
    } else {
      const urgent = left < 6 * 3600 * 1000;
      const when = `<b>${timeLeft(left)}</b> (Tue, Nov 3, 6:00 p.m. ET)`;
      if (urgent) {
        html = filled === 16
          ? `<p><strong>Your picks aren't sealed yet.</strong> All 16 are filled in. Seal them before picks close in ${when} or they won't count.</p>`
          : `<p><strong>You haven't sealed your picks yet.</strong> You've filled in ${filled} of 16 races. Picks close in ${when}, and unsealed picks won't count.</p>`;
      } else {
        html = filled === 16
          ? `<p><strong>All 16 picks are in and saved, but not sealed.</strong> There's no rush. Seal them once you're sure, any time before picks close in ${when}. Sealing is final.</p>`
          : `<p><strong>You haven't sealed your picks yet.</strong> You've filled in ${filled} of 16 races. Your picks save automatically, so you can leave and come back any time. Seal them once you're sure, before picks close in ${when}.</p>`;
      }
      if (tab !== "picks") html += `<button type="button" class="btn" id="banner-go">Go to your picks</button>`;
      el.className = "banner" + (urgent ? " urgent" : "");
    }
    el.innerHTML = html;
    el.hidden = false;
    const go = $("banner-go");
    if (go) go.onclick = () => document.querySelector('#tabs [data-tab="picks"]').click();
  }
  // Tick the countdown, and redraw everything once when the deadline passes so the cards lock
  let wasPast = pastDeadline();
  setInterval(() => {
    if (!me) return;
    const past = pastDeadline();
    if (past !== wasPast) { wasPast = past; loadModels().then(renderAll); } else renderBanner();
  }, 30000);

  // ---- the Senate call (leaderboard headline) ----
  // Control is decided once the called races alone settle it: D needs 51 of their own
  // (Osborn and Bodnar count as independents), R needs 50 (VP tiebreak). 54+ D seats is a sweep.
  const SWEEP = ["TX", "MI", "ME", "NC", "GA", "OH", "IA", "AK", "NH", "MN"];
  function senateCall() {
    const sc = seats("results");
    let open = 0, dOpen = 0;
    STATES.forEach(st => {
      const res = resultOf(st.id);
      if (!res.called || res.w === 0) { open++; if (!st.ind) dOpen++; }
    });
    const demWon = id => resultOf(id).w === -1;
    if (sc.d >= 51) return { sc, party: "d", tier: sc.d >= 54 || SWEEP.every(demWon) ? "sweep" : sc.d >= 52 ? "flip" : "narrowly flip" };
    if (sc.r >= 50) return { sc, party: "r", tier: sc.r >= 52 ? "hold" : "narrowly hold" };
    if (sc.d + dOpen < 51 && sc.r + open < 50) return { sc, party: "i" };
    return null;
  }
  function renderHeadline() {
    const el = $("headline");
    const call = me && tab === "leaderboard" ? senateCall() : null;
    el.hidden = !call;
    if (!call) return;
    const who = { d: "Democrats", r: "Republicans", i: "Independents" }[call.party];
    const verb = call.party === "i" ? "decide" : call.tier;
    const tail = call.tier === "sweep" ? `<br>in stunning fashion` : "";
    const line = `<span class="${call.party}">${who}</span> <em>${verb}</em> the Senate${tail}`;
    const out = call.sc.open ? ` · ${call.sc.open} race${call.sc.open === 1 ? "" : "s"} still out` : "";
    el.innerHTML = `<h2>${line}</h2><p class="sb-labels"><span>Senate ${seatText({ ...call.sc, open: 0 })}${out}</span></p>`;
  }

  // ---- which rows each tab shows ----
  const others = () => players.filter(p => p.id !== uid());
  // Only sealed players can ever be compared, so they're the only ones offered
  const comparable = () => others().filter(p => p.sealed);
  // Models are visible to players once picks close (the database hides them before that)
  const hasModel = id => Object.keys(docs[modelKey(id)].picks).length > 0;
  const modelTarget = () => {
    const m = MODELS.find(x => "model:" + x.id === compareId);
    return m && hasModel(m.id) ? { id: compareId, display_name: m.name, model: m.id } : null;
  };
  const target = () => modelTarget() || comparable().find(p => p.id === compareId) || null;
  // Admins can see every sealed player's picks without sealing (see the disclaimer under Rules → Notes)
  const canSeeSealed = () => docs.me.sealed || isAdmin();
  function compareSeal(t) {
    const n = esc(t.display_name);
    const mine = canSeeSealed(), theirs = !!t.sealed;
    if (mine && theirs) return null;
    const late = pastDeadline();
    if (!mine && !theirs) return {
      line: late ? `<strong>Neither of you sealed before the deadline.</strong> Picks can't be compared.` : `<strong>Neither of you has sealed yet.</strong> You and ${n} both need to seal before you can compare.`,
      map: "until you both seal" };
    if (!mine) return {
      line: late ? `<strong>${n} sealed, but you didn't before the deadline.</strong> Picks can't be compared.` : `<strong>${n} has sealed.</strong> Seal your picks to see theirs.`,
      map: "until you seal" };
    return {
      line: late ? `<strong>${n} didn't seal before the deadline.</strong> Their picks stay hidden.` : `<strong>${n} hasn't sealed yet.</strong> Their picks appear once they seal.`,
      map: `until ${n} seals` };
  }
  function rowsFor() {
    const you = { key: "me", name: "You", visible: true };
    const actual = { key: "results", name: "Actual", mapName: "Official results", visible: true };
    if (tab === "results" && entryTarget !== "results") {
      const m = MODELS.find(x => x.id === entryTarget);
      return [{ key: modelKey(m.id), name: m.name, visible: true }, actual];
    }
    if (tab === "results" || tab === "leaderboard") return [actual];
    if (tab === "compare" && compareView === "pf") {
      const pf = { key: "pf", name: "Players' Forecast", visible: hasPf() };
      if (!pf.visible) { pf.sealedHtml = "<strong>Seal your picks to see the Players' Forecast.</strong> Everyone can see it once picks close."; pf.mapSeal = "until you seal"; }
      return [pf];
    }
    if (tab === "compare") {
      const t = target();
      if (!t) return [you, actual];
      if (t.model) return [you, { key: modelKey(t.model), name: t.display_name, visible: true }, actual];
      const seal = compareSeal(t);
      const them = { key: "them", name: t.display_name, visible: !seal && themFor === t.id };
      if (seal) { them.sealedHtml = seal.line; them.mapSeal = seal.map; }
      else if (themFor !== t.id) { them.sealedHtml = "<strong>Loading…</strong>"; them.mapSeal = "loading"; }
      return [you, them, actual];
    }
    return [you, actual];
  }
  let rowByKey = {};

  // ---- the line ----
  function renderLine(rows) {
    const plot = $("plot");
    let maxAbs = 0;
    rows.forEach(r => { if (r.visible) entries(r.key).forEach(e => { maxAbs = Math.max(maxAbs, Math.abs(e.v)); }); });
    const D = Math.min(50, Math.max(15, Math.ceil((maxAbs + 1) / 5) * 5));
    const step = D <= 20 ? 5 : 10;
    const pct = v => ((Math.max(-D, Math.min(D, v)) + D) / (2 * D)) * 100;
    plot.style.setProperty("--zero-pct", pct(0) + "%");
    plot.innerHTML = "";

    const axis = document.createElement("div");
    axis.className = "axis";
    for (let t = -D; t <= D; t += step) {
      const el = document.createElement("span");
      el.className = "tick" + (t < 0 ? " d" : t > 0 ? " r" : "");
      el.style.left = pct(t) + "%";
      el.textContent = t === 0 ? "" : "+" + Math.abs(t);
      axis.appendChild(el);
    }
    plot.appendChild(axis);

    const width = plot.clientWidth || 600;
    const chipW = width < 480 ? 44 : 50, chipH = width < 480 ? 36 : 40, gapX = 3, laneH = chipH + 6;

    rows.forEach(r => {
      const key = r.key;
      const row = document.createElement("div");
      row.className = "row";
      const head = document.createElement("div");
      head.className = "row-head";
      const name = document.createElement("span");
      name.className = "row-name";
      name.textContent = r.name;
      head.appendChild(name);
      row.appendChild(head);

      if (!r.visible) {
        const s = document.createElement("div");
        s.className = "sealed";
        s.innerHTML = `<span class="seal-icon">HIDDEN</span><span>${r.sealedHtml || ""}</span>`;
        row.appendChild(s);
        plot.appendChild(row);
        return;
      }

      const list = entries(key);
      // results: called races count in the tally right away; ones without a margin are listed under the line
      const pending = key === "results" ? callsIn().filter(c => c.v === null) : [];
      const tallyList = key === "results" ? callsIn().map(c => ({ v: c.w }))
        : key.startsWith("m_") ? STATES.map(st => ({ v: forecastWinner(docs[key].picks[st.id]) })).filter(x => x.v !== null)
        : list;
      if (tallyList.length) {
        const dem = tallyList.filter(e => e.v < -0.04).length, rep = tallyList.filter(e => e.v > 0.04).length, even = tallyList.length - dem - rep;
        const tally = document.createElement("span");
        tally.className = "row-tally";
        tally.innerHTML = `<span class="d">D/I ${dem}</span> · <span class="r">R ${rep}</span>${even ? " · even " + even : ""}${tallyList.length < 16 ? " · " + (16 - tallyList.length) + " to go" : ""}`;
        head.appendChild(tally);
      }
      let pendingEl = null;
      if (pending.length) {
        pendingEl = document.createElement("div");
        pendingEl.className = "row-pending";
        pendingEl.innerHTML = `<span>Called, margin pending: ${pending.map(c => `<b>${c.st.id}</b> ${c.w < 0 ? c.st.L : c.st.R}`).join(" · ")}</span>`;
      }
      const sc = seats(key);
      const seatPill = document.createElement("span");
      seatPill.className = "row-tally row-seats";
      seatPill.innerHTML = `Senate ${seatText(sc)} · <b class="${sc.control.cls}">${sc.control.text}</b>`;
      head.appendChild(seatPill);
      if (!list.length && pendingEl) {
        row.appendChild(pendingEl);
        plot.appendChild(row);
        return;
      }
      if (!list.length) {
        const e = document.createElement("div");
        e.className = "row-empty";
        e.innerHTML = key === "results"
          ? `<span>Results go here on election night${isAdmin() && tab !== "results" ? ". Enter them under Results entry." : " as races are called."}</span>`
          : `<span>No picks yet. ${key === "me" && tab === "picks" ? "Enter margins below and they'll land here." : ""}</span>`;
        row.appendChild(e);
        plot.appendChild(row);
        return;
      }

      // stack chips into lanes so close calls don't overlap
      const items = list.map(e => ({ ...e, x: (pct(e.v) / 100) * width })).sort((a, b) => a.x - b.x || a.v - b.v);
      const laneRight = [];
      items.forEach(it => {
        let lane = laneRight.findIndex(x => it.x - chipW / 2 >= x + gapX);
        if (lane === -1) { lane = laneRight.length; laneRight.push(-Infinity); }
        laneRight[lane] = it.x + chipW / 2;
        it.lane = lane;
      });
      const lanes = document.createElement("div");
      lanes.className = "lanes";
      lanes.style.height = (laneRight.length * laneH + 10) + "px";
      items.forEach(it => {
        const c = chipColor(it.st, it.v);
        const chip = document.createElement("div");
        chip.className = "chip" + (Math.abs(it.v) > D ? " over" + (it.v < 0 ? " left" : "") : "") +
          (key === "results" && !(docs.results.picks[it.st.id] || {}).off ? " prov" : "");
        chip.style.left = pct(it.v) + "%";
        chip.style.top = (it.lane * laneH + 2) + "px";
        chip.style.background = c.bg;
        chip.style.color = c.fg;
        chip.title = `${it.st.name}: ${fmt(it.st, it.v)} (${r.name})`;
        chip.innerHTML = `<b>${it.st.id}</b><span>${fmt(it.st, it.v)}</span>`;
        lanes.appendChild(chip);
      });
      row.appendChild(lanes);
      if (pendingEl) row.appendChild(pendingEl);
      plot.appendChild(row);
    });

    const zero = document.createElement("div");
    zero.className = "zero";
    zero.style.left = pct(0) + "%";
    zero.innerHTML = '<span class="zero-tag">EVEN</span>';
    plot.appendChild(zero);
  }

  // ---- the maps ----
  let mapPaths = {}, mapSig = "", hatchPaths = {};
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.hidden = true;
  document.body.appendChild(tip);

  $("legend").innerHTML =
    `<span><i style="background:linear-gradient(90deg,rgb(29,71,200),rgb(158,163,174))"></i>Dem</span>` +
    `<span><i style="background:linear-gradient(90deg,rgb(176,126,6),rgb(158,163,174))"></i>Ind</span>` +
    `<span><i style="background:linear-gradient(90deg,rgb(158,163,174),rgb(196,30,46))"></i>Rep</span>` +
    `<span><i style="background:var(--safe-d)"></i>Safe D</span>` +
    `<span><i style="background:var(--safe-r)"></i>Safe R</span>` +
    `<span><i style="background:var(--map-pending)"></i>No pick yet</span>` +
    `<span><i style="background:var(--map-none)"></i>No race</span>`;

  function buildMaps(rows) {
    const NS = "http://www.w3.org/2000/svg";
    const wrap = $("maps");
    wrap.innerHTML = "";
    mapPaths = {};
    rows.forEach(r => {
      const key = r.key, label = r.mapName || r.name;
      const fig = document.createElement("figure");
      fig.className = "map-panel";
      fig.dataset.key = key;
      fig.innerHTML = `<figcaption><span class="row-name">${esc(label)}</span><span class="row-tally" data-role="tally"></span></figcaption><div class="seatbar" data-role="seats"></div><div class="map-box"></div>`;
      const svg = document.createElementNS(NS, "svg");
      svg.setAttribute("viewBox", "0 0 975 610");
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-label", key === "results" ? "Results map" : key === "me" ? "Your map" : `${label}'s map`);
      mapPaths[key] = {};
      if (key === "results") {
        // Light diagonal stripes mark races that are called but don't have a margin yet
        svg.innerHTML = `<defs><pattern id="hatch-results" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="7" class="hatch-line"/></pattern></defs>`;
        hatchPaths = {};
      }
      Object.keys(PATHS).forEach(ab => {
        const p = document.createElementNS(NS, "path");
        p.setAttribute("d", PATHS[ab]);
        p.dataset.st = ab;
        p.dataset.map = key;
        if (BY_ID[ab]) p.classList.add("game");
        svg.appendChild(p);
        mapPaths[key][ab] = p;
        if (key === "results" && BY_ID[ab]) {
          const h = document.createElementNS(NS, "path");
          h.setAttribute("d", PATHS[ab]);
          h.setAttribute("class", "hatch");
          h.setAttribute("fill", "url(#hatch-results)");
          h.style.display = "none";
          svg.appendChild(h);
          hatchPaths[ab] = h;
        }
      });
      fig.querySelector(".map-box").appendChild(svg);
      const seal = document.createElement("div");
      seal.className = "map-seal";
      seal.hidden = true;
      seal.innerHTML = '<span class="seal-icon">HIDDEN</span><span data-role="seal-text"></span>';
      fig.querySelector(".map-box").appendChild(seal);
      wrap.appendChild(fig);
    });
  }

  function renderMaps(rows) {
    const sig = rows.map(r => r.key + ":" + r.name).join("|");
    if (sig !== mapSig) { hideTip(); buildMaps(rows); mapSig = sig; }
    $("maps-title").textContent = rows.length === 1 ? "The Map" : "The Maps";
    rows.forEach(r => {
      const key = r.key;
      const fig = $("maps").querySelector(`.map-panel[data-key="${key}"]`);
      const visible = r.visible;
      const seal = fig.querySelector(".map-seal");
      seal.hidden = visible;
      seal.querySelector("[data-role=seal-text]").textContent = r.mapSeal || "";
      Object.entries(mapPaths[key]).forEach(([ab, p]) => {
        let fill;
        if (BY_ID[ab]) {
          let v = visible ? signed(docs[key].picks[ab]) : null;
          if (visible && key.startsWith("m_") && v === null) { const fw = forecastWinner(docs[key].picks[ab]); if (fw !== null) v = fw * FULL; }
          if (visible && key === "results") {
            const res = resultOf(ab);
            v = res.called ? (res.v !== null ? res.v : res.w * FULL) : null;
            if (hatchPaths[ab]) hatchPaths[ab].style.display = res.called && res.v === null ? "" : "none";
          }
          fill = v === null ? "var(--map-pending)" : chipColor(BY_ID[ab], v).bg;
        } else if (SAFE[ab]) {
          fill = SAFE[ab] === "D" ? "var(--safe-d)" : "var(--safe-r)";
        } else {
          fill = "var(--map-none)";
        }
        p.style.fill = fill;
      });
      const tally = fig.querySelector("[data-role=tally]");
      const seatsEl = fig.querySelector("[data-role=seats]");
      if (!visible) {
        tally.textContent = "hidden";
        seatsEl.innerHTML = `<div class="sb-track sealed-track"></div><div class="sb-labels"><span>Senate balance hidden</span></div>`;
        return;
      }
      seatsEl.innerHTML = seatBar(seats(key));
      const list = key === "results" ? callsIn().map(c => ({ v: c.w }))
        : key.startsWith("m_") ? STATES.map(st => ({ v: forecastWinner(docs[key].picks[st.id]) })).filter(x => x.v !== null)
        : entries(key);
      const dem = list.filter(e => e.v < -0.04).length, rep = list.filter(e => e.v > 0.04).length;
      tally.innerHTML = list.length
        ? `<span class="d">D/I ${dem}</span> · <span class="r">R ${rep}</span>${list.length < 16 ? " · " + (16 - list.length) + " to go" : ""}`
        : (key === "results" ? "no races called yet" : "no picks yet");
    });
  }

  function tipHTML(key, ab) {
    const st = BY_ID[ab];
    const name = STATE_NAMES[ab] || ab;
    if (!st) {
      if (SAFE[ab]) return `<div class="tip-title">${name}</div><div class="tip-row">Senate race in 2026 · <b>Safe ${SAFE[ab]}</b></div><div class="tip-row">Not in play</div>`;
      return `<div class="tip-title">${name}</div><div class="tip-row">No Senate race in 2026</div>`;
    }
    const row = rowByKey[key] || { visible: false, name: "" };
    const lp = st.ind ? "I" : "D";
    let html = `<div class="tip-title">${name}${st.rcv ? '<span class="tag">Ranked choice</span>' : ""}</div>` +
      `<div class="tip-row">${st.L} (${lp}) vs ${st.R} (R)</div>` +
      (st.also ? `<div class="tip-row">Also running: ${st.also}</div>` : "") +
      (st.winnerOnly ? `<div class="tip-row">Scored on winner only</div>` : "");
    const who = key === "results" ? "Result" : key === "me" ? "Your pick" : key === "pf" ? "Players' Forecast" : `${esc(row.name)}'s pick`;
    if (!row.visible) return html + `<div class="tip-row">${who}: <b>hidden</b></div>`;
    if (key === "pf" && pfStats[ab]) {
      const sx = pfStats[ab], v = signed(docs.pf.picks[ab]), c = chipColor(st, v);
      const lead = sx.left >= sx.right ? { name: st.L, k: sx.left } : { name: st.R, k: sx.right };
      const mine = signed(docs.me.picks[ab]), mc = mine === null ? null : chipColor(st, mine);
      return html + `<div class="tip-row">${who}: <span class="tip-chip" style="background:${c.bg};color:${c.fg}">${fmt(st, v)}</span></div>` +
        `<div class="tip-row"><b>${Math.round(100 * lead.k / sx.n)}%</b> picked ${lead.name} · ${sx.n} player${sx.n === 1 ? "" : "s"}</div>` +
        `<div class="tip-row">You: ${mine === null ? "<b>no pick</b>" : `<span class="tip-chip" style="background:${mc.bg};color:${mc.fg}">${fmt(st, mine)}</span>`}</div>`;
    }
    if (key === "results") {
      const res = resultOf(ab);
      if (res.called && res.v === null) return html + `<div class="tip-row">Result: <b>${res.w < 0 ? st.L : st.R}</b> wins · margin pending</div>`;
    }
    const p = docs[key].picks[ab];
    const v = signed(p);
    if (v === null) {
      if (p && p.side && key.startsWith("m_")) return html + `<div class="tip-row">${who}: <b>${p.side === "L" ? st.L : st.R}</b> favored · no margin published</div>`;
      if (p && p.side && key !== "results") return html + `<div class="tip-row">${who}: <b>${p.side === "L" ? st.L : st.R}</b>, no margin yet</div>`;
      return html + `<div class="tip-row">${who}: <b>${key === "results" ? "not called yet" : "none yet"}</b></div>`;
    }
    const c = chipColor(st, v);
    const chip = `<span class="tip-chip" style="background:${c.bg};color:${c.fg}">${fmt(st, v)}</span>`;
    if (Math.abs(v) < 0.05) return html + `<div class="tip-row">${who}: <b>dead even</b>${chip}</div>`;
    const winner = v < 0 ? st.L : st.R;
    const verb = key === "results" ? (p && p.off ? "won by" : "leads by") : "by";
    if (key === "results" && !(p && p.off)) return html + `<div class="tip-row">${who}: <b>${winner}</b> ${verb} ${trim(Math.abs(v))} pts${chip}</div><div class="tip-row">Provisional margin, still being counted</div>`;
    if (key !== "results") return html + `<div class="tip-row">${key === "me" ? "You" : esc(row.name)} picked <b>${winner}</b>${chip}</div>`;
    return html + `<div class="tip-row">${who}: <b>${winner}</b> ${verb} ${trim(Math.abs(v))} pts${chip}</div>`;
  }
  let hotPath = null;
  function showTip(path, x, y) {
    if (hotPath && hotPath !== path) hotPath.classList.remove("hot");
    hotPath = path;
    path.classList.add("hot");
    path.parentNode.appendChild(path); // bring outline to front
    const h = path.dataset.map === "results" && hatchPaths[path.dataset.st];
    if (h) path.parentNode.appendChild(h); // keep "margin pending" stripes on top of the hovered state
    tip.innerHTML = tipHTML(path.dataset.map, path.dataset.st);
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    let left = x + 14, top = y + 14;
    if (left + r.width > window.innerWidth - 8) left = x - r.width - 14;
    if (top + r.height > window.innerHeight - 8) top = y - r.height - 14;
    tip.style.left = Math.max(8, left) + "px";
    tip.style.top = Math.max(8, top) + "px";
  }
  function hideTip() {
    tip.hidden = true;
    if (hotPath) { hotPath.classList.remove("hot"); hotPath = null; }
  }
  $("maps").addEventListener("pointermove", e => {
    const path = e.target.closest("path[data-st]");
    if (path) showTip(path, e.clientX, e.clientY); else hideTip();
  });
  $("maps").addEventListener("pointerleave", e => { if (e.pointerType === "mouse") hideTip(); });
  $("maps").addEventListener("pointerdown", e => {
    const path = e.target.closest("path[data-st]");
    if (path) showTip(path, e.clientX, e.clientY);
  });
  document.addEventListener("pointerdown", e => { if (!e.target.closest("#maps, #dist-grid")) hideTip(); });
  window.addEventListener("scroll", () => { if (!tip.hidden) hideTip(); }, { passive: true });

  // ---- entry panel (your picks, or results for admins) ----
  const editKey = () => (tab === "results" ? (entryTarget === "results" ? "results" : modelKey(entryTarget)) : "me");
  function editable() {
    if (!me) return false;
    if (editKey() !== "me") return isAdmin();
    return !docs.me.sealed && !pastDeadline();
  }
  // Ballotpedia candidate pages are First_Last, with the state added when another person shares the name
  const BP_OVERRIDE = {
    "Dan Sullivan": "Dan_S._Sullivan_(United_States_Senator_from_Alaska)",
    "Mike Rogers": "Mike_Rogers_(Michigan)",
    "Mike Collins": "Mike_Collins_(Georgia)",
    "Ashley Moody": "Ashley_B._Moody",
    "Adam Hamilton": "Adam_Hamilton_(Kansas)",
    "Susan Collins": "Susan_Collins_(Maine)",
  };
  const bpLink = name => "https://ballotpedia.org/" + (BP_OVERRIDE[name] || name.replace(/ /g, "_"));
  const bpA = name => `<a href="${bpLink(name)}" target="_blank" rel="noopener">${name}</a>`;
  let cardsBuilt = false;
  function buildCards() {
    const wrap = $("cards");
    wrap.innerHTML = "";
    STATES.forEach(st => {
      const card = document.createElement("article");
      card.className = "card";
      card.dataset.st = st.id;
      if (st.ind) card.dataset.ind = "";
      card.innerHTML = `
        <div class="card-top">
          <h3>${st.name}</h3>${st.rcv ? '<span class="tag">Ranked choice</span>' : ""}${st.winnerOnly ? '<span class="tag">Winner only</span>' : ""}
          <span class="mini" data-role="mini">—</span>
        </div>
        <div class="pick">
          <button type="button" class="cand L${st.ind ? " ind" : ""}" data-side="L" aria-pressed="false">${st.L}<small>${st.ind ? "IND" : "DEM"}</small></button>
          <button type="button" class="cand R" data-side="R" aria-pressed="false">${st.R}<small>REP</small></button>
        </div>
        <label class="official" hidden><input type="checkbox" data-role="official"> Official margin</label>
        <label class="by">wins by <input id="pts-${st.id}" type="number" inputmode="decimal" min="0" max="99" step="0.1" placeholder="0.0"> pts</label>
        <p class="learn"><span>Ballotpedia ↗ ${bpA(st.L)} · ${bpA(st.R)}</span>${st.also ? `<button type="button" class="note-btn" popovertarget="note-${st.id}" aria-label="About the ${st.name} race">ⓘ</button>` : ""}</p>${st.also ? `<div class="note-pop" popover id="note-${st.id}"><p><b>${st.name}</b></p><p>Also running: ${bpA(st.also.replace(/ \(.\)$/, ""))} (${st.also.match(/\((.)\)$/)[1]}).${st.winnerOnly ? " Your margin shows on the line and map, but only the winner counts toward your score." : ""}</p><button type="button" class="btn ghost" popovertarget="note-${st.id}" popovertargetaction="hide">Close</button></div>` : ""}`;
      wrap.appendChild(card);
    });
    cardsBuilt = true;
  }
  function syncCards() {
    if (!cardsBuilt) buildCards();
    const canEdit = editable();
    const picks = docs[editKey()].picks;
    document.querySelectorAll(".card").forEach(card => {
      const st = BY_ID[card.dataset.st];
      const p = picks[st.id] || {};
      card.dataset.side = p.side || ""; // tints the margin box's focus ring to the chosen party
      card.querySelectorAll(".cand").forEach(b => {
        b.setAttribute("aria-pressed", String(p.side === b.dataset.side));
        b.disabled = !canEdit;
      });
      const off = card.querySelector("[data-role=official]");
      off.closest("label").hidden = editKey() !== "results";
      off.checked = !!p.off;
      off.disabled = !canEdit || signed(p) === null; // a race needs a margin before it can be official
      const input = card.querySelector("input[type=number]");
      input.disabled = !canEdit;
      if (document.activeElement !== input) input.value = (p.pts === null || p.pts === undefined) ? "" : p.pts;
      const v = signed(p);
      const mini = card.querySelector("[data-role=mini]");
      mini.textContent = fmt(st, v);
      if (v !== null) { const c = chipColor(st, v); mini.style.background = c.bg; mini.style.color = c.fg; }
      else { mini.style.background = ""; mini.style.color = ""; }
    });
  }
  function sealedWhen(iso) {
    if (!iso) return "";
    try { return " on " + new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); } catch (e) { return ""; }
  }
  function renderEntryHead() {
    const head = $("entry-head");
    const key = editKey();
    const n = entries(key).length;
    const touched = Object.keys(docs[key].picks).length; // any race with a candidate or margin, even if incomplete
    let title, right = "", note = "";
    if (key.startsWith("m_")) {
      const m = MODELS.find(x => modelKey(x.id) === key);
      title = `${m.name} forecast`;
      if (touched) right = '<button type="button" class="btn ghost" id="clear">Clear forecast</button>';
      note = `Enter ${m.name}'s final forecast: its projected winner and margin in each race. Players see it after picks close (Tue, Nov 3, 6:00 p.m. ET). It's shown for comparison and never ranked.`;
    } else if (key === "results") {
      title = "Actual results";
      const fin = docs.results.final;
      right = (touched && !fin ? '<button type="button" class="btn ghost" id="clear">Clear results</button>' : "") +
        (fin
          ? '<span class="locked-note"><span class="seal-icon">FINAL</span>Marked final.</span><button type="button" class="btn ghost" id="unfinal">Reopen</button>'
          : (callsIn().length ? '<button type="button" class="btn" id="final">Mark results final</button>' : ""));
      note = fin
        ? "The leaderboard shows these as the final standings. Reopen if a result needs to change."
        : "Select the winner as soon as a race is called. Enter the margin at about 95% of expected vote and update it as counting continues. Tick Official margin once the count is essentially complete (99%+) or on Nov 20. Medals wait until all 16 are official.";
    } else {
      title = "Your picks";
      const d = docs.me;
      if (d.sealed) {
        right = `<span class="locked-note"><span class="seal-icon">SEALED</span>Sealed${sealedWhen(d.sealed_at)}. These are final.</span>`;
      } else if (pastDeadline()) {
        right = `<span class="locked-note">Picks closed at 6:00 p.m. ET on Nov 3. These weren't sealed, so they don't count.</span>`;
      } else {
        const ok = complete(d.picks);
        right = `${touched ? '<button type="button" class="btn ghost" id="clear">Clear picks</button>' : ""}<button type="button" class="btn" id="seal" ${ok ? "" : "disabled"}>Seal picks</button>`;
        note = n === 16 && !ok
          ? "Every race needs a winner and a margin above 0 before you can seal."
          : "Select a winner, then enter how many points you think they'll win by. For example, if you think they'll win 52% to 48%, enter 4. Click a winner again to clear a race.";
      }
    }
    const canSave = key !== "me" ? isAdmin() : !docs.me.sealed && !pastDeadline();
    const switcher = tab === "results" && isAdmin()
      ? `<div class="entry-switch-row"><div class="seg entry-switch" role="group" aria-label="What you're entering">` +
        [{ id: "results", name: "Results" }].concat(MODELS).map(x =>
          `<button type="button" data-target="${x.id}" aria-pressed="${entryTarget === x.id}">${esc(x.name)}</button>`).join("") + `</div></div>`
      : "";
    head.innerHTML = `${switcher}<h2>${title}</h2><span class="count">${key === "results" ? `${callsIn().length} / 16 called · ${n} with margins · ${STATES.filter(st => (docs.results.picks[st.id] || {}).off).length} official` : `${n} / 16 placed`}</span>${canSave && touched ? `<span class="saved" id="saved-ind">${savedText(key)}</span>` : ""}<span class="spacer"></span>${right}`;
    $("entry-note").textContent = note;
    head.querySelectorAll(".entry-switch button").forEach(b => b.onclick = async () => {
      if (b.dataset.target === entryTarget) return;
      await settle(editKey());
      entryTarget = b.dataset.target;
      confirmOpen = false;
      entryError = "";
      renderAll();
    });
    const sealBtn = $("seal"); if (sealBtn) sealBtn.onclick = () => { confirmOpen = "seal"; renderConfirm(); };
    const clear = $("clear"); if (clear) clear.onclick = () => { confirmOpen = "clear"; renderConfirm(); };
    const fin = $("final"); if (fin) fin.onclick = () => { confirmOpen = "final"; renderConfirm(); };
    const unfin = $("unfinal"); if (unfin) unfin.onclick = () => setFinal(false);
  }
  function renderConfirm() {
    const slot = $("confirm-slot");
    const key = editKey();
    if (confirmOpen === "clear") {
      const n = Object.keys(docs[key].picks).length;
      if (!n || !editable()) { confirmOpen = false; renderConfirm(); return; }
      const what = key === "results" ? "the entered results" : key === "me" ? "all of your picks" : "this forecast";
      slot.innerHTML = `<div class="confirm"><p>Clear ${what}? This can't be undone.</p><button type="button" class="btn" id="clear-yes">Clear</button><button type="button" class="btn ghost" id="clear-no">Cancel</button></div>`;
      $("clear-yes").onclick = () => { docs[key].picks = {}; confirmOpen = false; queueWrite(key); renderAll(); };
      $("clear-no").onclick = () => { confirmOpen = false; renderConfirm(); };
      return;
    }
    if (confirmOpen === "final" && key === "results" && isAdmin() && !docs.results.final) {
      const n = entries("results").length;
      slot.innerHTML = `<div class="confirm"><p>Mark results final? The leaderboard will tell everyone these are the final standings.${n < 16 ? ` Only ${n} of 16 races have a result.` : ""} You can reopen later if something changes.</p><button type="button" class="btn" id="final-yes">Mark final</button><button type="button" class="btn ghost" id="final-no">Cancel</button></div>`;
      $("final-yes").onclick = () => setFinal(true);
      $("final-no").onclick = () => { confirmOpen = false; renderConfirm(); };
      return;
    }
    if (confirmOpen === "seal" && key === "me" && editable() && complete(docs.me.picks)) {
      slot.innerHTML = `<div class="confirm warn"><p><strong>Sealing is permanent.</strong> Your picks already save automatically, so you don't need to seal to keep them. Once you seal, you can't change or unseal any of your 16 picks, even before the deadline. You'll be able to compare with every other player who has sealed.</p><button type="button" class="btn" id="seal-yes">Seal my picks</button><button type="button" class="btn ghost" id="seal-no">Cancel</button></div>`;
      $("seal-yes").onclick = seal;
      $("seal-no").onclick = () => { confirmOpen = false; renderConfirm(); };
      return;
    }
    confirmOpen = false;
    slot.innerHTML = entryError ? `<p class="msg error" role="alert">${esc(entryError)}</p>` : "";
  }

  $("cards").addEventListener("click", e => {
    const b = e.target.closest(".cand");
    if (!b || b.disabled || !editable()) return;
    const key = editKey();
    const id = b.closest(".card").dataset.st;
    const picks = docs[key].picks;
    const input = $("pts-" + id);
    if (picks[id] && picks[id].side === b.dataset.side) {
      // selecting the chosen candidate again clears this race
      delete picks[id];
      if (input) { input.value = ""; input.blur(); }
      queueWrite(key);
      renderAll();
      return;
    }
    const p = { ...(picks[id] || { pts: null }) };
    p.side = b.dataset.side;
    picks[id] = p;
    queueWrite(key);
    renderAll();
    if (input && (p.pts === null || p.pts === undefined || p.pts === "")) input.focus();
  });
  $("cards").addEventListener("change", e => {
    const box = e.target.closest("[data-role=official]");
    if (!box || !editable() || editKey() !== "results") return;
    const id = box.closest(".card").dataset.st;
    docs.results.picks[id] = { ...(docs.results.picks[id] || {}), off: box.checked };
    queueWrite("results");
    renderAll();
  });
  $("cards").addEventListener("input", e => {
    const input = e.target.closest("input[type=number]");
    if (!input || !editable()) return;
    const key = editKey();
    const id = input.closest(".card").dataset.st;
    const picks = docs[key].picks;
    const p = { ...(picks[id] || {}) };
    const raw = input.value.trim();
    p.pts = raw === "" || isNaN(+raw) ? null : Math.min(99, Math.abs(+raw));
    picks[id] = p;
    queueWrite(key);
    renderAll();
  });

  // ---- scorecard (Your picks and Compare) ----
  function renderScore(rows) {
    const el = $("score");
    const people = rows.filter(r => r.key !== "results" && r.visible);
    const results = callsIn();
    let html = "<h2>Scorecard</h2>";
    if (!results.length) {
      el.innerHTML = html + `<p class="score-wait">Scores appear as soon as the first result is entered on election night.</p>`;
      return;
    }
    const sign = v => Math.abs(v) < 0.05 ? 0 : Math.sign(v);
    const stats = {};
    people.forEach(p => { stats[p.key] = { called: 0, n: 0, mn: 0, err: 0 }; });
    const rowsOut = [];
    const order = c => (c.v !== null ? c.v : c.w * 100);
    results.sort((a, b) => order(a) - order(b)).forEach(({ st, v: actual, w }) => {
      const pr = {};
      people.forEach(p => {
        const g = signed(docs[p.key].picks[st.id]);
        pr[p.key] = g;
        // models may publish a winner without a margin
        const fw = g !== null ? sign(g) : (p.key.startsWith("m_") ? forecastWinner(docs[p.key].picks[st.id]) : null);
        if (fw === null) return;
        const s = stats[p.key];
        s.n++;
        if (!st.winnerOnly && actual !== null && g !== null) { s.mn++; s.err += Math.abs(g - actual); }
        if (fw === w) s.called++;
      });
      rowsOut.push({ st, actual, w, pr });
    });
    const avg = k => stats[k].mn ? stats[k].err / stats[k].mn : null;
    let winLeader = null, missLeader = null;
    if (people.length === 2) {
      const [a, b] = people.map(p => p.key);
      if (stats[a].called !== stats[b].called) winLeader = stats[a].called > stats[b].called ? a : b;
      const ma = avg(a), mb = avg(b);
      if (ma !== null && mb !== null && ma !== mb) missLeader = ma < mb ? a : b;
    }
    const withMargin = results.filter(c => c.v !== null).length;
    html += `<p class="score-wait">${results.length} of 16 races called${withMargin < results.length ? ` · ${withMargin} with margins` : ""}.</p>`;
    html += `<div class="duel">` + people.map(p => {
      const s = stats[p.key], a = avg(p.key);
      const badges = [winLeader === p.key ? "most winners" : "", missLeader === p.key ? "closest margins" : ""].filter(Boolean).join(" · ");
      return `<div class="duelist${winLeader === p.key || missLeader === p.key ? " lead" : ""}"><h3>${esc(p.name)}${badges ? "<em>" + badges + "</em>" : ""}</h3>
        <div class="stat"><span>Winners called</span><b>${s.called} / ${s.n}</b></div>
        <div class="stat"><span>Average miss</span><b>${a === null ? "—" : trim(a) + " pts"}</b></div></div>`;
    }).join("") + `</div>`;
    html += `<div class="table-wrap"><table><thead><tr><th>State</th>${people.map(p => `<th>${esc(p.name)}</th>`).join("")}<th>Actual</th></tr></thead><tbody>` +
      rowsOut.map(r => `<tr><td>${r.st.name}${r.st.winnerOnly ? ' <span class="tag">Winner only</span>' : ""}</td>` +
        people.map(p => {
          const g = r.pr[p.key];
          const fw = g !== null ? sign(g) : (p.key.startsWith("m_") ? forecastWinner(docs[p.key].picks[r.st.id]) : null);
          const mark = fw === null ? "" : (fw === r.w ? '<span class="mark ok" title="Called the winner">✓</span>' : '<span class="mark miss" title="Missed the winner">✗</span>');
          if (g === null && fw !== null) return `<td class="m ${valClass(r.st, fw)}">${fw < 0 ? (r.st.ind ? "I" : "D") : "R"} win ${mark}</td>`;
          return `<td class="m ${valClass(r.st, g)}">${fmt(r.st, g)} ${mark}</td>`;
        }).join("") +
        (r.actual !== null
          ? `<td class="m ${valClass(r.st, r.actual)}">${fmt(r.st, r.actual)}${(docs.results.picks[r.st.id] || {}).off ? "" : ' <span class="prov-tag" title="Provisional: still being counted">prov.</span>'}</td></tr>`
          : `<td class="m ${valClass(r.st, r.w)}">${r.w < 0 ? (r.st.ind ? "I" : "D") : "R"} win · margin TBD</td></tr>`)).join("") +
      `</tbody></table></div>`;
    el.innerHTML = html;
  }

  // ---- leaderboard ----
  const winnerOf = v => (Math.abs(v) < 0.05 ? 0 : Math.sign(v));
  // Same scoring as the server's leaderboard(): winners called, and average miss without Montana
  // A forecast's winner comes from its margin, or from the winner alone when no margin was published
  const forecastWinner = p => { const g = signed(p); if (g !== null) return winnerOf(g); return p && (p.side === "L" || p.side === "R") ? (p.side === "L" ? -1 : 1) : null; };
  // Scores a forecast on the called races it covers: winners from every call, misses once both margins exist
  function scoreAgainstResults(picks) {
    let called = 0, of = 0, n = 0, err = 0;
    const missing = [], winnersOnly = [];
    callsIn().forEach(({ st, v, w }) => {
      const fw = forecastWinner(picks[st.id]);
      if (fw === null) { missing.push(st.name); return; }
      of++;
      if (fw === w) called++;
      const g = signed(picks[st.id]);
      if (g === null) { if (!st.winnerOnly) winnersOnly.push(st.name); return; }
      if (!st.winnerOnly && v !== null) { n++; err += Math.abs(g - v); }
    });
    return { called, of, missing, winnersOnly, avg_miss: n ? err / n : null };
  }
  function modelScores() {
    const out = MODELS.filter(m => hasModel(m.id)).map(m =>
      ({ id: "model:" + m.id, model: m.id, display_name: m.name, ...scoreAgainstResults(docs[modelKey(m.id)].picks) }));
    if (hasPf()) out.push({ id: "model:pf", model: "pf", display_name: "Players' Forecast", ...scoreAgainstResults(docs.pf.picks) });
    return out;
  }
  const MEDAL = ["", "1st", "2nd", "3rd"];
  function placeify(list, same) {
    list.forEach((r, i) => { r.place = i > 0 && same(list[i - 1], r) ? list[i - 1].place : i + 1; });
    return list;
  }
  // Medals are awarded once all 16 margins are official, or once an admin marks results final
  function medal(place) {
    const allIn = docs.results.final || STATES.every(st => { const p = docs.results.picks[st.id]; return signed(p) !== null && p.off; });
    return allIn && place <= 3
      ? `<span class="medal m${place}" title="${MEDAL[place]} place" aria-label="${MEDAL[place]} place">${place}</span>`
      : `<span class="medal mx" aria-label="Place ${place}">${place}</span>`;
  }
  function boardBar() {
    const btns = [{ key: "all", short: "Everyone" }].concat(GROUPS).map(g =>
      `<button type="button" data-filter="${g.key}" aria-pressed="${lbFilter === g.key}">${g.short}</button>`).join("");
    const opts = groupOptions(me.grp);
    const mine = window.PL_ARCHIVE ? ""
      : isAdmin()
      ? `<span class="my-grp">You're on every group's leaderboard as host</span>`
      : `<label class="my-grp">Your group <select id="my-grp">${opts}</select></label>`;
    return `<div class="lb-bar"><div class="seg" role="group" aria-label="Which leaderboard">${btns}</div>${mine}</div>` +
      `<p class="msg error" id="grp-msg" role="alert"></p>`;
  }
  // Small tag after names: ADMN for admins on every leaderboard, otherwise the group on the Everyone view
  const grpTag = p => {
    if (players.some(x => x.id === p.id && x.is_admin)) return ` <span class="gtag g-admin" title="Admin">ADMN</span>`;
    const g = GROUP_BY[p.grp];
    return lbFilter === "all" && g ? ` <span class="gtag g-${g.key}" title="${esc(g.name)}">${esc(g.code)}</span>` : "";
  };
  // Redraws (realtime, the 30s poll) replace the tables, so keep each board's scroll position
  function renderBoard() {
    const el = $("leaderboard");
    const key = w => lbFilter + "|" + ((w.closest(".board") || {}).querySelector?.("h3")?.textContent || "");
    const kept = new Map([...el.querySelectorAll(".board .table-wrap")].map(w => [key(w), w.scrollTop]));
    drawBoard();
    el.querySelectorAll(".board .table-wrap").forEach(w => { const t = kept.get(key(w)); if (t) w.scrollTop = t; });
  }
  function drawBoard() {
    const el = $("leaderboard");
    // Admins (the host) know everyone, so they appear on every group's leaderboard
    const adminIds = new Set(players.filter(p => p.is_admin).map(p => p.id));
    const inView = p => lbFilter === "all" || p.grp === lbFilter || adminIds.has(p.id);
    const shown = players.filter(inView);
    const sealed = shown.filter(p => p.sealed), open = shown.filter(p => !p.sealed);
    const rowsIn = board.filter(inView);
    const racesIn = board.length ? board[0].races_in : 0;
    const you = id => (id === uid() ? " (you)" : "");
    const title = lbFilter === "all" ? "Leaderboard" : `Leaderboard · ${GROUP_BY[lbFilter].name}`;
    let html = `<h2>${title}</h2>` + boardBar();
    if (!shown.length) {
      el.innerHTML = html + `<p class="score-wait">No one has joined this group yet.</p>`;
      return;
    }
    if (!racesIn) {
      html += `<p class="panel-lede">${sealed.length} of ${shown.length} player${shown.length === 1 ? " has" : "s have"} sealed. Rankings appear once the first result is entered on election night.</p>`;
      html += `<h3>Sealed</h3>` + (sealed.length
        ? `<ul class="sealed-list">${sealed.map(p => `<li><span class="seal-icon">SEALED</span>${esc(p.display_name)}${you(p.id)}${grpTag(p)}</li>`).join("")}</ul>`
        : `<p class="score-wait">No one has sealed yet.</p>`);
      if (open.length) {
        html += `<h3>${pastDeadline() ? "Didn't seal" : "Not sealed yet"}</h3><ul class="sealed-list">${open.map(p => `<li class="no">${esc(p.display_name)}${you(p.id)}${grpTag(p)}</li>`).join("")}</ul>`;
      }
      el.innerHTML = html;
      return;
    }
    // ties are judged on the same 2-decimal average that's displayed
    const missKey = r => (r.avg_miss === null ? Infinity : Math.round(Number(r.avg_miss) * 100));
    const showMiss = r => (r.avg_miss === null ? "—" : Number(r.avg_miss).toFixed(2) + " pts");
    const byName = (a, b) => a.display_name.localeCompare(b.display_name);
    if (!rowsIn.length) {
      el.innerHTML = html + `<p class="score-wait">No one in this group sealed their picks.</p>`;
      return;
    }
    const rows = rowsIn.map(r => ({ ...r }));
    const byWins = placeify(rows.slice().sort((a, b) => (b.called - a.called) || (missKey(a) - missKey(b)) || byName(a, b)),
      (a, b) => a.called === b.called && missKey(a) === missKey(b));
    const byMiss = placeify(rows.filter(r => r.avg_miss !== null).map(r => ({ ...r })).sort((a, b) => (missKey(a) - missKey(b)) || byName(a, b)),
      (a, b) => missKey(a) === missKey(b));
    // Models slot in where their score would rank, without taking a place from any player
    const models = modelScores();
    const withModels = (list, ahead) => {
      const out = list.slice();
      models.forEach(m => {
        let i = out.findIndex(r => !r.model && ahead(m, r));
        if (i === -1) i = out.length;
        out.splice(i, 0, m);
      });
      return out;
    };
    const winsList = withModels(byWins, (m, r) => m.called > r.called || (m.called === r.called && missKey(m) < missKey(r)));
    const missList = withModels(byMiss, (m, r) => missKey(m) < missKey(r)).filter(r => !(r.model && r.avg_miss === null));
    const tr = (r, cells) => r.model
      ? `<tr class="model mt-${r.model}"><td class="place"></td><td><span class="model-name">${esc(r.display_name)}</span> <span class="mtag mt-${r.model}"${r.model === "pf" ? ' title="The median of all sealed picks in each race"' : ""}>${r.model === "pf" ? "MEDIAN" : "MODEL"}</span></td>${cells}</tr>`
      : `<tr class="${r.id === uid() ? "me" : ""}"><td class="place">${medal(r.place)}</td><td>${esc(r.display_name)}${you(r.id)}${grpTag(r)}</td>${cells}</tr>`;
    html += docs.results.final
      ? `<p class="lb-status final"><span class="seal-icon">FINAL</span>All results are in. These are the final standings. · ${rows.length} sealed player${rows.length === 1 ? "" : "s"}</p>`
      : `<p class="lb-status"><span class="live-dot" aria-hidden="true"></span><span><b>Results are still coming in</b> · ${racesIn} of 16 races called · ${STATES.filter(st => (docs.results.picks[st.id] || {}).off).length} margins official. Standings may change as races are called and counts are updated. · ${rows.length} sealed player${rows.length === 1 ? "" : "s"}</span></p>`;
    html += `<div class="boards">` +
      `<div class="board"><h3>Most winners called</h3><p class="hint">How many race winners you correctly predicted. Ties are given to the player with the smaller average margin miss.</p><div class="table-wrap"><table><thead><tr><th></th><th>Player</th><th>Winners called</th></tr></thead><tbody>` +
        winsList.map(r => tr(r, `<td class="m">${r.called} / ${r.model ? r.of : racesIn}</td>`)).join("") +
      `</tbody></table></div></div>` +
      `<div class="board"><h3>Closest margins</h3><p class="hint">How far off your predicted margins were, on average, in points.</p>` +
        (byMiss.length
          ? `<div class="table-wrap"><table><thead><tr><th></th><th>Player</th><th>Average miss</th></tr></thead><tbody>` +
            missList.map(r => tr(r, `<td class="m">${showMiss(r)}</td>`)).join("") + `</tbody></table></div>`
          : `<p class="score-wait">Appears once a race other than Montana has a result.</p>`) +
      `</div></div>` +
      models.filter(m => m.missing.length).map(m => `<p class="hint model-note">${esc(m.display_name)} has no forecast for ${m.missing.join(", ")}, so it's scored only on the races it forecast.</p>`).join("") +
      models.filter(m => m.winnersOnly.length).map(m => `<p class="hint model-note">${esc(m.display_name)} published a winner but no margin for ${m.winnersOnly.join(", ")}, so that race counts toward winners called only.</p>`).join("") +
      (models.some(m => m.model !== "pf")
        ? `<p class="hint model-note">Forecasts from <a href="https://www.natesilver.net/p/nate-silver-2026-midterm-election-senate-model" target="_blank" rel="noopener">Silver Bulletin</a> and <a href="https://fiftyplusone.news/forecast/senate" target="_blank" rel="noopener">FiftyPlusOne</a> are shown for comparison and are unranked. Party Lines is not affiliated with or endorsed by either. All trademarks are the property of their respective owners.</p>`
        : "");
    el.innerHTML = html;
  }

  // ---- Everyone view: one dot plot per race ----
  // Shared geometry: every race uses the same ±15 scale; picks past 15 sit at the edge, marked with an arrow
  const DIST = { W: 300, padX: 14, axisH: 18, top: 14, D: 15 };
  const distX = v => DIST.padX + ((Math.max(-DIST.D, Math.min(DIST.D, v)) + DIST.D) / (2 * DIST.D)) * (DIST.W - 2 * DIST.padX);
  const distVals = (st, rows) => rows.map(r => ({ id: r.user_id, v: signed((r.races || {})[st.id]) })).filter(x => x.v !== null).sort((a, b) => a.v - b.v);
  // Stack dots in columns one dot wide
  function distStack(vals, r) {
    const cols = {};
    return vals.map(d => { const c = Math.round((distX(d.v) - DIST.padX) / (2 * r)); const i = cols[c] = (cols[c] || 0) + 1; return { ...d, cx: DIST.padX + c * 2 * r, i: i - 1 }; });
  }
  // One dot size and one height for all 16 plots, set by the tallest stack in any race:
  // plots grow taller first (up to a cap), and only then do all dots shrink together
  function distLayout(rows) {
    const tallestAt = r => Math.max(1, ...STATES.map(st => Math.max(0, ...distStack(distVals(st, rows), r).map(d => d.i + 1))));
    const minH = 104, maxH = 190, fixed = DIST.top + DIST.axisH;
    let r = 5.5, t = tallestAt(r);
    let H = Math.max(minH, fixed + 2 * r * t + 2);
    if (H > maxH) {
      H = maxH;
      for (let k = 0; k < 8 && fixed + 2 * r * t > H; k++) { r = Math.max(2.2, (H - fixed) / (2 * t)); t = tallestAt(r); }
    }
    return { r, H };
  }
  function distChart(st, rows, names, layout) {
    const { W, padX, axisH, top, D } = DIST, { H } = layout, x = distX;
    const vals = distVals(st, rows);
    const actual = signed(docs.results.picks[st.id]);
    const overL = vals.some(d => d.v < -D), overR = vals.some(d => d.v > D);
    const r = layout.r, placed = distStack(vals, r);
    const base = H - axisH;
    // The pick (or tied picks) closest to the actual margin gets a gold ring
    const miss = v => Math.round(Math.abs(v - actual) * 100) / 100;
    const bestMiss = actual !== null && vals.length ? Math.min(...vals.map(d => miss(d.v))) : null;
    const nBest = bestMiss === null ? 0 : vals.filter(d => miss(d.v) === bestMiss).length;
    const lab = v => (v === 0 ? "0" : (v < 0 ? (st.ind ? "I" : "D") : "R") + "+" + Math.abs(v));
    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${st.name}: ${vals.length} picks">`;
    svg += `<line class="d-axis" x1="${padX}" x2="${W - padX}" y1="${base}" y2="${base}"/>`;
    [-15, -10, -5, 0, 5, 10, 15].forEach(t => {
      svg += `<line class="d-tick" x1="${x(t)}" x2="${x(t)}" y1="${base}" y2="${base + 4}"/><text class="d-lab${t < 0 ? (st.ind ? " i" : " d") : t > 0 ? " r" : ""}" x="${x(t)}" y="${H - 3}">${lab(t)}</text>`;
    });
    svg += `<line class="d-zero" x1="${x(0)}" x2="${x(0)}" y1="${top - 6}" y2="${base}"/>`;
    if (overL) svg += `<text class="d-over" x="${padX - 9}" y="${base - 2}">‹</text>`;
    if (overR) svg += `<text class="d-over" x="${W - padX + 9}" y="${base - 2}">›</text>`;
    placed.forEach(d => {
      const cy = base - r - d.i * 2 * r, c = chipColor(st, d.v);
      const mine = d.id === uid(), best = bestMiss !== null && miss(d.v) === bestMiss;
      svg += `<circle class="d-dot${mine ? " mine" : ""}" cx="${d.cx}" cy="${cy}" r="${Math.max(1, r - 0.6)}" fill="${c.bg}" data-id="${d.id}" data-v="${d.v}" data-st="${st.id}"${best ? ` data-miss="${bestMiss}" data-tied="${nBest > 1 ? 1 : 0}"` : ""}/>`;
      if (best) svg += `<circle class="d-best" cx="${d.cx}" cy="${cy}" r="${r + 1.6}"/>`;
      if (mine) svg += `<circle class="d-ring" cx="${d.cx}" cy="${cy}" r="${r + (best ? 3.4 : 1.6)}"/>`;
    });
    if (actual !== null) {
      svg += `<line class="d-actual" x1="${x(actual)}" x2="${x(actual)}" y1="${top - 6}" y2="${base}"/><text class="d-actual-lab" x="${x(actual)}" y="${top - 8}">Actual ${fmt(st, actual)}</text>`;
    }
    svg += `</svg>`;
    return `<figure class="dist-card"><figcaption><b>${st.name}</b>${st.winnerOnly ? '<span class="tag">Winner only</span>' : ""}<span class="count">${vals.length}</span></figcaption>${svg}</figure>`;
  }
  function renderDist() {
    const head = $("dist-head"), grid = $("dist-grid");
    if (!canSeeSealed()) {
      head.innerHTML = `<p class="score-wait">Seal your picks to see everyone's. Once you've sealed, every sealed player's margins show up here, race by race.</p>`;
      grid.innerHTML = "";
      return;
    }
    const names = Object.fromEntries(players.map(p => [p.id, p.display_name]));
    const rows = everyone.filter(r => names[r.user_id]);
    head.innerHTML = `<h2>Everyone's picks</h2><p class="panel-lede">Each dot is one player's margin, Democrats and independents to the left of even, Republicans to the right. Your pick is ringed in black, and the pick closest to the actual margin is ringed in gold. Hover or tap a dot to see whose it is.</p>`;
    const layout = distLayout(rows);
    grid.innerHTML = STATES.map(st => distChart(st, rows, names, layout)).join("");
  }
  // On touch screens, a tap picks the nearest dot within a fingertip's reach
  function dotAt(e, reach) {
    const hit = e.target.closest("circle.d-dot");
    if (hit) return hit;
    const svg = e.target.closest(".dist-card svg");
    if (!svg) return null;
    let best = null, bestD = reach;
    svg.querySelectorAll("circle.d-dot").forEach(c => {
      const r = c.getBoundingClientRect(), d = Math.hypot(r.left + r.width / 2 - e.clientX, r.top + r.height / 2 - e.clientY);
      if (d < bestD) { bestD = d; best = c; }
    });
    return best;
  }
  function showDotTip(dot, e) {
    const st = BY_ID[dot.dataset.st], v = +dot.dataset.v;
    const p = players.find(x => x.id === dot.dataset.id);
    const c = chipColor(st, v);
    const m = dot.dataset.miss;
    const prov = m !== undefined && !(docs.results.picks[st.id] || {}).off ? " (provisional)" : "";
    const close = m === undefined ? "" : `<div class="tip-row tip-best">${dot.dataset.tied === "1" ? "Tied for closest" : "Closest pick"}: off by <b>${+m === 0 ? "0" : m} pts</b>${prov}</div>`;
    tip.innerHTML = `<div class="tip-title">${esc(p ? p.display_name : "Player")}${dot.dataset.id === uid() ? " (you)" : ""}</div><div class="tip-row">${st.name}: <span class="tip-chip" style="background:${c.bg};color:${c.fg}">${fmt(st, v)}</span></div>${close}`;
    tip.hidden = false;
    const rr = tip.getBoundingClientRect();
    let left = e.clientX + 14, topY = e.clientY + 14;
    if (left + rr.width > window.innerWidth - 8) left = e.clientX - rr.width - 14;
    if (topY + rr.height > window.innerHeight - 8) topY = e.clientY - rr.height - 14;
    tip.style.left = Math.max(8, left) + "px";
    tip.style.top = Math.max(8, topY) + "px";
  }
  $("dist-grid").addEventListener("pointermove", e => {
    if (e.pointerType !== "mouse") return;
    const dot = dotAt(e, 0);
    if (dot) showDotTip(dot, e); else hideTip();
  });
  $("dist-grid").addEventListener("pointerdown", e => {
    const dot = dotAt(e, e.pointerType === "mouse" ? 0 : 22);
    if (dot) showDotTip(dot, e); else hideTip();
  });
  $("dist-grid").addEventListener("pointerleave", e => { if (e.pointerType === "mouse") hideTip(); });
  $("cmp-view").addEventListener("click", async e => {
    const b = e.target.closest("[data-view]");
    if (!b || b.dataset.view === compareView) return;
    compareView = b.dataset.view;
    save("pl-cmpview", compareView);
    hideTip();
    if (compareView === "all") await loadEveryone();
    if (compareView === "pf") await loadForecast();
    renderAll();
  });

  // ---- views ----
  function renderCompareBar() {
    const bar = $("compare-bar");
    bar.hidden = tab !== "compare";
    if (bar.hidden) return;
    document.querySelectorAll("#cmp-view button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.view === compareView)));
    // A short introduction when comparing with a forecasting model, for players who don't know it
    const tm = compareView === "one" && target();
    const mdl = tm && tm.model && MODELS.find(m => m.id === tm.model);
    $("model-about").hidden = !mdl;
    if (mdl) $("model-about").innerHTML = `The predictions from <a href="${mdl.url}" target="_blank" rel="noopener">${esc(mdl.name)}</a> ${mdl.about} Shown here is its final forecast before polls closed. Party Lines isn't affiliated with ${esc(mdl.name)}.`;
    $("cmp-one").hidden = compareView !== "one";
    const sel = $("compare-select");
    const list = comparable();
    const waiting = others().length - list.length;
    $("compare-note").textContent = waiting
      ? `${waiting} other player${waiting === 1 ? " hasn't" : "s haven't"} sealed yet and will appear here once they do.`
      : "";
    const models = MODELS.filter(m => hasModel(m.id));
    if (!list.length && !models.length) {
      sel.innerHTML = `<option value="">${others().length ? "No one else has sealed yet" : "No one else has joined yet"}</option>`;
      sel.dataset.html = "";
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    const opt = p => `<option value="${esc(p.id)}">${esc(p.display_name)}</option>`;
    const html = GROUPS.map(g => {
      const inG = list.filter(p => p.grp === g.key);
      return inG.length ? `<optgroup label="${esc(g.name)}">${inG.map(opt).join("")}</optgroup>` : "";
    }).join("") + (models.length
      ? `<optgroup label="Forecasting Models">${models.map(m => `<option value="model:${m.id}">${esc(m.name)}</option>`).join("")}</optgroup>`
      : "");
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
    sel.value = compareId || "";
  }
  function setStatus(text, live) {
    if (window.PL_ARCHIVE) { text = "Archive · final results"; live = false; }
    const s = $("status");
    s.textContent = text;
    s.classList.toggle("live", !!live);
  }
  function renderChrome() {
    const signedIn = !!session, member = !!me;
    $("nav").hidden = !member;
    $("auth").hidden = member;
    $("signin-box").hidden = signedIn;
    $("join-box").hidden = !signedIn || member;
    $("rules").hidden = member && tab !== "rules";
    const acct = $("account");
    acct.hidden = !signedIn;
    if (signedIn && window.PL_ARCHIVE) {
      // Archive: no accounts. Visitors pick a player to see the game as that player saw it.
      const list = players.slice().sort((x, y) => x.display_name.toLowerCase().localeCompare(y.display_name.toLowerCase()));
      const key = uid() + "|" + list.map(p => p.id).join(",");
      if (acct.dataset.key !== key) {
        acct.dataset.key = key;
        acct.innerHTML = `<label for="viewas">Viewing as</label><select id="viewas">${list.map(p => `<option value="${esc(p.id)}"${p.id === uid() ? " selected" : ""}>${esc(p.display_name)}</option>`).join("")}</select>`;
        $("viewas").onchange = e => window.PL_viewAs(e.target.value);
      }
    } else if (signedIn) {
      const who = member ? me.display_name : session.user.email;
      acct.innerHTML = `<b>${esc(who)}</b>${isAdmin() ? " · admin" : ""} · <button type="button" class="linkbtn" id="signout">Sign out</button>`;
      $("signout").onclick = signOut;
    }
    document.querySelector('#tabs [data-tab="results"]').hidden = !isAdmin();
    document.querySelector('#tabs [data-tab="report"]').hidden = !window.PL_ARCHIVE; // the report card is an archive feature
    document.querySelectorAll("#tabs button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.tab === tab)));
    const dist = member && tab === "compare" && compareView === "all";
    const pfView = member && tab === "compare" && compareView === "pf";
    $("pf-sec").hidden = !pfView;
    const game = member && !dist && (tab === "picks" || tab === "compare" || tab === "results");
    $("dist-sec").hidden = !dist;
    // The leaderboard shows the official results map, updating live as races are called
    const boardMap = member && tab === "leaderboard";
    $("maps-sec").hidden = !(game || boardMap);
    $("maps-sec").classList.toggle("solo", boardMap);
    // In the Players' Forecast view, the map moves into the forecast box (text left, map right)
    const mapsSec = $("maps-sec");
    if (pfView && mapsSec.parentNode !== $("pf-map")) $("pf-map").appendChild(mapsSec);
    if (!pfView && mapsSec.parentNode === $("pf-map")) $("line-sec").before(mapsSec);
    mapsSec.classList.toggle("in-pf", pfView);
    // On Results entry the cards are what matter, so the map(s) above them stay small
    const entryMaps = member && tab === "results";
    mapsSec.classList.toggle("compact", entryMaps && entryTarget === "results");
    mapsSec.classList.toggle("compact-2", entryMaps && entryTarget !== "results");
    $("line-sec").hidden = !game || pfView;
    $("entry-sec").hidden = !member || !(tab === "picks" || tab === "results");
    $("score").hidden = !member || dist || pfView || !(tab === "picks" || tab === "compare");
    $("leaderboard").hidden = !member || tab !== "leaderboard";
    $("report").hidden = !member || tab !== "report";
    $("compare-bar").hidden = !member || tab !== "compare";
    if (!member || tab !== "compare") $("model-about").hidden = true;
    if (!member || tab !== "leaderboard") $("headline").hidden = true;
  }
  function renderAll() {
    renderChrome();
    renderBanner();
    renderGroupCheck();
    if (!me) return;
    if (tab === "leaderboard") {
      const rows = rowsFor();
      rowByKey = Object.fromEntries(rows.map(r => [r.key, r]));
      renderMaps(rows);
      renderHeadline();
      renderBoard();
      return;
    }
    if (tab === "report") { if (window.PL_renderReport) window.PL_renderReport($("report"), uid()); return; }
    if (tab === "rules") return;
    renderCompareBar();
    if (tab === "compare" && compareView === "all") { renderDist(); return; }
    const rows = rowsFor();
    rowByKey = Object.fromEntries(rows.map(r => [r.key, r]));
    if (tab === "compare" && compareView === "pf") {
      const n = Math.max(0, ...Object.values(pfStats).map(x => x.n));
      $("pf-note").textContent = hasPf() ? `Based on ${n} sealed player${n === 1 ? "" : "s"}. Hover a state to see how split the picks were, next to your own pick.` : "";
      renderMaps(rows);
      return;
    }
    renderMaps(rows);
    renderLine(rows);
    if (tab === "picks" || tab === "results") { syncCards(); renderEntryHead(); renderConfirm(); }
    if (tab === "picks" || tab === "compare") renderScore(rows);
  }

  document.querySelectorAll("#tabs button").forEach(b => b.addEventListener("click", () => {
    if (b.dataset.tab === tab) return;
    tab = b.dataset.tab;
    confirmOpen = false;
    entryError = "";
    save(TAB_KEY, tab);
    hideTip();
    if (tab === "leaderboard") scheduleRefresh();
    if (tab === "compare") { loadThem(); if (compareView === "all") loadEveryone().then(renderAll); }
    renderAll();
  }));
  $("leaderboard").addEventListener("click", e => {
    const b = e.target.closest("[data-filter]");
    if (!b) return;
    lbFilter = b.dataset.filter;
    save("pl-board", lbFilter);
    renderBoard();
  });
  $("leaderboard").addEventListener("change", async e => {
    if (e.target.id !== "my-grp") return;
    const grp = e.target.value;
    e.target.disabled = true;
    const { data, error } = await sb.rpc("set_group", { grp });
    if (error || !data || !data.ok) {
      renderBoard();
      $("grp-msg").textContent = (data && data.error) || (error && error.message) || "Couldn't change your group.";
      return;
    }
    me.grp = grp;
    me.grp_confirmed = true;
    await refreshLists();
    renderAll();
  });
  $("compare-select").addEventListener("change", e => {
    compareId = e.target.value || null;
    save("pl-compare", compareId);
    loadThem();
    renderAll();
  });

  let resizeT;
  new ResizeObserver(() => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (me && !$("line-sec").hidden) renderLine(rowsFor()); }, 80);
  }).observe($("plot"));

  // ---- saving ----
  const savedText = key => (dirty[key] || inflight[key] ? "Saving…" : "✓ Saved");
  function showSaved(key) {
    const el = $("saved-ind");
    if (el && key === editKey()) el.textContent = savedText(key);
  }
  function queueWrite(key) {
    dirty[key] = true;
    entryError = "";
    setStatus("Saving…", true);
    clearTimeout(timers[key]);
    timers[key] = setTimeout(() => flush(key), 600);
  }
  async function flush(key) {
    if (inflight[key]) { again[key] = true; return; }
    inflight[key] = true;
    const races = JSON.parse(JSON.stringify(docs[key].picks));
    let error = null;
    try {
      if (key === "me") {
        ({ error } = await sb.from("picks").upsert({ user_id: uid(), races }, { onConflict: "user_id" }));
      } else if (key.startsWith("m_")) {
        const r = await sb.from("benchmarks").update({ races }).eq("id", key.slice(2)).select("id");
        error = r.error || (r.data && r.data.length ? null : { message: "Only admins can enter model forecasts." });
      } else {
        const r = await sb.from("results").update({ races }).eq("id", 1).select("id");
        error = r.error || (r.data && r.data.length ? null : { message: "Only admins can enter results." });
      }
    } catch (e) {
      error = { message: "Couldn't save. Check your connection." };
    }
    inflight[key] = false;
    if (error) {
      again[key] = false;
      dirty[key] = false;
      entryError = error.message || "Couldn't save.";
      setStatus("Couldn't save", false);
      await reloadDoc(key); // show what the server actually has
      renderAll();
      return;
    }
    if (again[key]) { again[key] = false; return flush(key); }
    dirty[key] = false;
    setStatus("Saved · live", true);
    showSaved(key);
  }
  async function settle(key) {
    clearTimeout(timers[key]);
    if (dirty[key] && !inflight[key]) await flush(key);
    while (inflight[key]) await new Promise(r => setTimeout(r, 80));
  }
  async function setFinal(value) {
    confirmOpen = false;
    await settle("results");
    const { data, error } = await sb.from("results").update({ final: value }).eq("id", 1).select("*");
    if (error || !data || !data.length) entryError = (error && error.message) || "Only admins can mark results final.";
    else { docs.results.final = !!data[0].final; docs.results.final_at = data[0].final_at || null; entryError = ""; }
    renderAll();
  }
  async function seal() {
    const btn = $("seal-yes");
    if (btn) btn.disabled = true;
    setStatus("Sealing…", true);
    await settle("me");
    const { data, error } = await sb.from("picks")
      .upsert({ user_id: uid(), races: docs.me.picks, sealed: true }, { onConflict: "user_id" })
      .select("races, sealed, sealed_at").single();
    confirmOpen = false;
    if (error) {
      entryError = error.message || "Couldn't seal your picks.";
      setStatus("Couldn't seal", false);
      await reloadDoc("me");
    } else {
      docs.me = norm(data);
      dirty.me = false;
      entryError = "";
      setStatus("Sealed · live", true);
      await refreshLists();
    }
    renderAll();
  }
  window.addEventListener("beforeunload", e => {
    if (Object.values(dirty).some(Boolean) || Object.values(inflight).some(Boolean)) { e.preventDefault(); e.returnValue = ""; }
  });

  // ---- loading ----
  async function reloadDoc(key) {
    if (key === "me") {
      const { data } = await sb.from("picks").select("races, sealed, sealed_at").eq("user_id", uid()).maybeSingle();
      docs.me = norm(data);
    } else if (key === "results") {
      const { data } = await sb.from("results").select("*").eq("id", 1).maybeSingle();
      docs.results = { picks: norm(data).picks, final: !!(data && data.final), final_at: (data && data.final_at) || null };
    } else if (key.startsWith("m_")) {
      const { data } = await sb.from("benchmarks").select("races").eq("id", key.slice(2)).maybeSingle();
      docs[key].picks = norm(data).picks;
    }
  }
  async function refreshLists() {
    const [pl, lb] = await Promise.all([sb.rpc("list_players"), sb.rpc("leaderboard")]);
    if (!pl.error) players = pl.data || [];
    if (!lb.error) board = lb.data || [];
    if (pastDeadline() || isAdmin()) await loadModels();
    await loadForecast();
    if (tab === "compare" && compareView === "all") await loadEveryone();
    if (!target()) {
      const firstModel = MODELS.find(m => hasModel(m.id));
      compareId = (comparable()[0] || {}).id || (firstModel ? "model:" + firstModel.id : null);
      save("pl-compare", compareId);
    }
    await loadThem();
  }
  function scheduleRefresh() {
    clearTimeout(refreshT);
    refreshT = setTimeout(() => { refreshLists().then(renderAll); }, 400);
  }
  // Fetch the compared player's picks once you've both sealed (the database refuses before that)
  async function loadThem() {
    const t = target();
    if (t && t.model) { themFor = null; return; }
    if (!t || !t.sealed || !canSeeSealed()) { themFor = null; docs.them = emptyDoc(); return; }
    if (themFor === t.id) return;
    const id = t.id;
    const { data } = await sb.from("picks").select("races, sealed, sealed_at").eq("user_id", id).maybeSingle();
    if (compareId !== id) return;
    if (data) { docs.them = norm(data); themFor = id; }
    renderAll();
  }
  async function loadForecast() {
    const { data, error } = await sb.rpc("players_forecast");
    if (error || !data) return;
    const picks = {}, stats = {};
    data.forEach(r => {
      const m = Number(r.median);
      picks[r.race] = Math.abs(m) < 0.05 ? { side: "R", pts: 0 } : { side: m < 0 ? "L" : "R", pts: Math.round(Math.abs(m) * 10) / 10 };
      stats[r.race] = { n: r.n, left: r.n_left, right: r.n_right, median: m };
    });
    docs.pf.picks = picks;
    pfStats = stats;
  }
  const hasPf = () => Object.keys(docs.pf.picks).length > 0;
  async function loadEveryone() {
    if (!canSeeSealed()) { everyone = []; return; }
    const { data, error } = await sb.from("picks").select("user_id, races").eq("sealed", true);
    if (!error && data) everyone = data;
  }
  async function loadModels() {
    const { data, error } = await sb.from("benchmarks").select("id, races");
    if (error || !data) return;
    data.forEach(row => {
      const key = modelKey(row.id);
      if (docs[key] && !dirty[key] && !inflight[key]) docs[key].picks = norm(row).picks;
    });
  }
  async function loadAll() {
    const [pk, rs] = await Promise.all([
      sb.from("picks").select("races, sealed, sealed_at").eq("user_id", uid()).maybeSingle(),
      sb.from("results").select("*").eq("id", 1).maybeSingle(),
    ]);
    docs.me = norm(pk.data);
    docs.results = { picks: norm(rs.data).picks, final: !!(rs.data && rs.data.final), final_at: (rs.data && rs.data.final_at) || null };
    themFor = null;
    docs.them = emptyDoc();
    await refreshLists();
  }

  function subscribe() {
    unsubscribe();
    channel = sb.channel("party-lines")
      .on("postgres_changes", { event: "*", schema: "public", table: "picks" }, payload => {
        const row = payload.new;
        if (row && row.user_id) {
          if (row.user_id === uid()) { if (!dirty.me && !inflight.me) docs.me = norm(row); }
          else if (row.user_id === themFor) docs.them = norm(row);
        }
        scheduleRefresh();
        renderAll();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "results" }, payload => {
        if (payload.new) {
          if (!dirty.results && !inflight.results) docs.results.picks = norm(payload.new).picks;
          docs.results.final = !!payload.new.final;
          docs.results.final_at = payload.new.final_at || null;
        }
        scheduleRefresh();
        renderAll();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "benchmarks" }, payload => {
        const row = payload.new, key = row && modelKey(row.id);
        if (key && docs[key] && !dirty[key] && !inflight[key]) docs[key].picks = norm(row).picks;
        renderAll();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "profiles" }, () => scheduleRefresh())
      .subscribe(status => {
        if (status === "SUBSCRIBED") setStatus("Live", true);
        else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") setStatus("Lost connection · reload to reconnect", false);
      });
    // Other players' seal status isn't pushed to you until you've sealed too, so poll the player list
    clearInterval(pollT);
    pollT = setInterval(() => { if (!document.hidden) scheduleRefresh(); }, 30000);
  }
  function unsubscribe() {
    if (channel) { sb.removeChannel(channel); channel = null; }
    clearInterval(pollT);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && me) scheduleRefresh(); });

  // ---- auth ----
  async function onSession(s, force) {
    const id = s && s.user ? s.user.id : null;
    session = s;
    if (!force && booted && id === handledUid) return; // token refreshes, repeat events
    handledUid = id;
    booted = true;
    if (!s) {
      me = null;
      DEADLINE = GAME_DEADLINE; wasPast = pastDeadline();
      unsubscribe();
      players = []; board = [];
      docs.me = emptyDoc(); docs.them = emptyDoc(); docs.results = { picks: {}, final: false, final_at: null };
      MODELS.forEach(m => { docs[modelKey(m.id)] = { picks: {} }; });
      docs.pf = { picks: {} }; pfStats = {};
      setStatus("Not signed in", false);
      renderAll();
      return;
    }
    setStatus("Connecting…", false);
    const { data: prof, error } = await sb.from("profiles").select("id, display_name, is_admin, grp, grp_confirmed").eq("id", id).maybeSingle();
    if (error) { setStatus("Couldn't connect · reload to retry", false); renderAll(); return; }
    me = prof || null;
    if (!me) {
      setStatus("Signed in · not joined", false);
      renderAll();
      $("join-name").focus();
      return;
    }
    const dl = await sb.rpc("my_deadline");
    const mine = !dl.error && typeof dl.data === "string" ? Date.parse(dl.data) : NaN;
    DEADLINE = Number.isFinite(mine) ? Math.max(GAME_DEADLINE, mine) : GAME_DEADLINE;
    wasPast = pastDeadline();
    if (tab === "results" && !me.is_admin) tab = "picks";
    if (tab === "report" && !window.PL_ARCHIVE) tab = "picks";
    if (!["picks", "compare", "leaderboard", "report", "rules", "results"].includes(tab)) tab = "picks";
    await loadAll();
    subscribe();
    renderAll();
  }
  async function signOut() {
    await Promise.all(Object.keys(dirty).filter(k => dirty[k]).map(settle));
    await sb.auth.signOut();
    await onSession(null, true);
  }

  $("signin-form").addEventListener("submit", async e => {
    e.preventDefault();
    const email = $("signin-email").value.trim();
    const msg = $("signin-msg"), btn = e.target.querySelector("button");
    if (!email) return;
    btn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Sending…";
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
    btn.disabled = false;
    if (error) { msg.className = "msg error"; msg.textContent = error.message; return; }
    msg.className = "msg ok";
    msg.textContent = `We sent a code to ${email}. Type it below. It can take a minute to arrive, so check spam too.`;
    codeEmail = email;
    $("code-form").hidden = false;
    $("code-msg").textContent = "";
    $("signin-code").value = "";
    $("signin-code").focus();
  });
  // Sign-in is by code only: email scanners (common at universities) open links, which would use up the one-time token
  let codeEmail = null;
  $("code-form").addEventListener("submit", async e => {
    e.preventDefault();
    const msg = $("code-msg"), btn = e.target.querySelector("button");
    const token = $("signin-code").value.replace(/\s/g, "");
    if (!codeEmail || !token) return;
    btn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Checking…";
    const { error } = await sb.auth.verifyOtp({ email: codeEmail, token, type: "email" });
    btn.disabled = false;
    if (error) { msg.className = "msg error"; msg.textContent = error.message; return; }
    msg.textContent = "";
    $("code-form").hidden = true;
    $("signin-msg").textContent = "";
  });
  // "Ask Riley" opens the player's email app with a password request already written
  $("ask-pw").addEventListener("click", () => {
    const name = $("join-name").value.trim();
    const email = session && session.user ? session.user.email : "";
    const body = `Hi Riley,\n\nI'd like to join Party Lines. Could you send me the password?\n\nName: ${name || "(your name)"}\nEmail: ${email}\n`;
    $("ask-pw").href = "mailto:rileyjamesrice01@gmail.com?subject=" + encodeURIComponent("Party Lines password request") + "&body=" + encodeURIComponent(body);
  });
  $("join-form").addEventListener("submit", async e => {
    e.preventDefault();
    const msg = $("join-msg"), btn = e.target.querySelector("button[type=submit]");
    const picked = e.target.querySelector("input[name=join-grp]:checked");
    if (!picked) { msg.className = "msg error"; msg.textContent = "Choose the group that fits you best."; return; }
    btn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Joining…";
    const { data, error } = await sb.rpc("join_game", { display_name: $("join-name").value, code: $("join-code").value, grp: picked.value });
    btn.disabled = false;
    if (error || !data || !data.ok) {
      msg.className = "msg error";
      msg.textContent = (data && data.error) || (error && error.message) || "Couldn't join.";
      return;
    }
    $("join-code").value = "";
    msg.textContent = "";
    tab = "picks";
    save(TAB_KEY, tab);
    await onSession(session, true);
  });

  // A magic link that failed (expired, already used) comes back with the reason in the URL hash
  (function showLinkError() {
    const h = new URLSearchParams(location.hash.replace(/^#/, ""));
    const err = h.get("error_description");
    if (!err) return;
    const msg = $("signin-msg");
    msg.className = "msg error";
    msg.textContent = err.replace(/\+/g, " ") + ". Request a new code below and type it in instead.";
    history.replaceState(null, "", location.pathname + location.search);
  })();

  sb.auth.onAuthStateChange((event, s) => {
    // run outside the auth callback; awaiting Supabase calls inside it can deadlock
    setTimeout(() => onSession(s), 0);
  });
  sb.auth.getSession().then(({ data }) => onSession(data.session));
})();
