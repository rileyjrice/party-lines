// PARTY LINES 2026 · archive mode
// The game has ended and Supabase is retired. This file stands in for the Supabase client:
// it serves the final results, the model forecasts and every sealed player's picks from
// archive.json, and computes the leaderboard and the Players' Forecast the same way the
// database did (see supabase/schema.sql: leaderboard() and players_forecast()).
// Players are shown under anonymous names. Nothing can be changed.
(() => {
  window.PL_ARCHIVE = true;
  const VIEW_KEY = "pl-viewas";
  const data = fetch("archive.json", { cache: "no-cache" }).then(r => {
    if (!r.ok) throw new Error("archive.json " + r.status);
    return r.json();
  });
  window.PL_archiveData = data; // the report card (report.js) reads the same data

  // Same rules as private.signed() and private.sgn()
  const signed = p => {
    if (!p || typeof p.pts !== "number") return null;
    const a = Math.abs(p.pts);
    if (a === 0) return 0;
    return p.side === "L" ? -a : p.side === "R" ? a : null;
  };
  const sgn = v => (Math.abs(v) < 0.05 ? 0 : Math.sign(v));

  function leaderboard(a) {
    const res = Object.entries(a.results.races || {}).map(([st, p]) => {
      const v = signed(p);
      const w = v !== null ? sgn(v) : p.side === "L" ? -1 : p.side === "R" ? 1 : null;
      return { st, v, w };
    }).filter(r => r.w !== null);
    return a.players.map(pl => {
      let called = 0, scored = 0, missSum = 0, missN = 0;
      res.forEach(r => {
        const g = signed((pl.races || {})[r.st]);
        if (g === null) return;
        scored++;
        if (sgn(g) === r.w) called++;
        if (r.st !== "MT" && r.v !== null) { missSum += Math.abs(g - r.v); missN++; }
      });
      return { id: pl.id, display_name: pl.name, grp: pl.grp, races_in: res.length, called, scored, avg_miss: missN ? missSum / missN : null };
    });
  }
  function playersForecast(a) {
    const by = {};
    a.players.forEach(pl => Object.entries(pl.races || {}).forEach(([st, p]) => {
      const m = signed(p);
      if (m !== null) (by[st] = by[st] || []).push(m);
    }));
    return Object.entries(by).map(([race, ms]) => {
      ms.sort((x, y) => x - y);
      const k = ms.length, median = k % 2 ? ms[(k - 1) / 2] : (ms[k / 2 - 1] + ms[k / 2]) / 2; // percentile_cont(0.5)
      return { race, median, n: k, n_left: ms.filter(m => m <= -0.05).length, n_right: ms.filter(m => m >= 0.05).length };
    });
  }

  const readOnly = { data: null, error: { message: "Party Lines 2026 has ended. This archive can't be changed." } };
  function query(table) {
    const f = {};
    let write = false;
    const q = {};
    ["select", "order", "limit"].forEach(m => (q[m] = () => q));
    ["update", "upsert", "insert", "delete"].forEach(m => (q[m] = () => { write = true; return q; }));
    q.eq = (k, v) => { f[k] = v; return q; };
    q.maybeSingle = q.single = () => q;
    q.then = (ok, bad) => data.then(a => {
      if (write) return readOnly;
      const pl = id => a.players.find(p => p.id === id);
      if (table === "profiles") {
        const p = pl(f.id);
        // Viewers never get admin powers in the archive, so Results entry stays hidden
        return { data: p ? { id: p.id, display_name: p.name, is_admin: false, grp: p.grp, grp_confirmed: true } : null, error: null };
      }
      if (table === "picks") {
        if (f.user_id) { const p = pl(f.user_id); return { data: p ? { races: p.races, sealed: true, sealed_at: p.sealed_at } : null, error: null }; }
        return { data: a.players.map(p => ({ user_id: p.id, races: p.races })), error: null };
      }
      if (table === "results") return { data: { id: 1, ...a.results }, error: null };
      if (table === "benchmarks") return { data: a.models.map(m => ({ id: m.id, name: m.name, races: m.races })), error: null };
      return { data: null, error: null };
    }).then(ok, bad);
    return q;
  }
  async function rpc(name) {
    const a = await data;
    if (name === "list_players") return { data: a.players.map(p => ({ id: p.id, display_name: p.name, is_admin: p.admin, grp: p.grp, sealed: true, sealed_at: p.sealed_at })).sort((x, y) => x.display_name.toLowerCase().localeCompare(y.display_name.toLowerCase())), error: null };
    if (name === "leaderboard") return { data: leaderboard(a), error: null };
    if (name === "players_forecast") return { data: playersForecast(a), error: null };
    if (name === "my_deadline") return { data: "2026-11-03T23:00:00Z", error: null };
    return readOnly;
  }

  // "Viewing as": the archive opens as the host, and visitors can switch to any player
  let authCb = null;
  const viewer = a => {
    let id = null;
    try { id = localStorage.getItem(VIEW_KEY); } catch (e) {}
    if (!a.players.some(p => p.id === id)) id = (a.players.find(p => p.admin) || a.players[0]).id;
    return id;
  };
  const sessionFor = id => ({ user: { id } });
  window.PL_viewAs = id => {
    try { localStorage.setItem(VIEW_KEY, id); } catch (e) {}
    if (authCb) authCb("SIGNED_IN", sessionFor(id));
  };

  const client = {
    auth: {
      getSession: () => data.then(a => ({ data: { session: sessionFor(viewer(a)) } }), () => ({ data: { session: null } })),
      onAuthStateChange: cb => { authCb = cb; return { data: { subscription: { unsubscribe() {} } } }; },
      signOut: async () => ({ error: null }),
      signInWithOtp: async () => readOnly,
      verifyOtp: async () => readOnly,
    },
    from: query,
    rpc,
    channel: () => { const c = { on: () => c, subscribe: () => c }; return c; }, // nothing changes, so nothing to listen for
    removeChannel: () => {},
  };
  window.supabase = { createClient: () => client };

  // "Find your name": a player types the email they signed in with and learns their anonymous name.
  // archive.json holds no email addresses, only a slow one-way hash of each (PBKDF2), so the list of
  // who played can't be read off the page; the check runs entirely in the visitor's browser.
  async function hashEmail(email, lk) {
    const hex = s => new Uint8Array(s.match(/../g).map(h => parseInt(h, 16)));
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(email), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: hex(lk.salt), iterations: lk.iterations }, base, 256);
    return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, "0")).join("");
  }
  // The intro under the logo becomes the archive message (there's no banner in the archive)
  function mountIntro(a) {
    const sub = document.querySelector(".mast-sub");
    if (!sub) return;
    let when = "";
    try { when = new Date(a.results.final_at).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" }); } catch (e) {}
    sub.textContent = `The 2026 game is over. Here's how ${a.players.length} players called 16 Senate races. ` +
      `Results are official as of ${when || "November 2026"}, though actual margins may shift slightly, and players appear under anonymous names. Thanks for playing, and see you in 2028!`;
  }
  // "Which one is me?" under Viewing as: a small email field that opens on click
  function mountFinder(a) {
    const lk = a.lookup, anchor = document.getElementById("account");
    if (!lk || !anchor || !(window.crypto && crypto.subtle) || document.getElementById("find-me")) return;
    const box = document.createElement("div");
    box.id = "find-me";
    box.className = "find-me";
    box.innerHTML = `<button type="button" class="linkbtn" id="find-toggle" aria-expanded="false" aria-controls="find-form">Which one is me?</button>` +
      `<form id="find-form" hidden><input type="email" id="find-email" autocomplete="email" placeholder="Enter your email" required aria-label="Enter your email"><button type="submit" class="btn">Find</button>` +
      `<p class="find-hint">Checked in your browser, never sent anywhere.</p></form>` +
      `<p class="find-out" id="find-out" role="status"></p>`;
    anchor.after(box);
    const form = box.querySelector("#find-form"), toggle = box.querySelector("#find-toggle");
    const out = box.querySelector("#find-out"), btn = form.querySelector("button"), hint = form.querySelector(".find-hint");
    // The privacy hint shows while typing, and goes away once an email has been found
    form.querySelector("input").addEventListener("input", () => { hint.hidden = false; });
    toggle.onclick = () => {
      const open = form.hidden;
      form.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      if (open) form.querySelector("input").focus(); else { out.textContent = ""; hint.hidden = false; }
    };
    form.addEventListener("submit", async e => {
      e.preventDefault();
      const email = form.querySelector("#find-email").value.trim().toLowerCase();
      if (!email) return;
      btn.disabled = true;
      out.textContent = "Checking…";
      try {
        const id = lk.entries[await hashEmail(email, lk)];
        const p = id && a.players.find(x => x.id === id);
        hint.hidden = !!p;
        if (p) {
          out.innerHTML = `You played as <b></b>. <button type="button" class="linkbtn" id="find-go">View as you</button>`;
          out.querySelector("b").textContent = p.name;
          out.querySelector("#find-go").onclick = () => { window.PL_viewAs(p.id); form.hidden = true; toggle.setAttribute("aria-expanded", "false"); out.textContent = ""; hint.hidden = false; };
        } else {
          out.textContent = "That email isn't in the archive. Try the one you signed in with, or ask Riley.";
        }
      } catch (err) {
        out.textContent = "Couldn't check that email in this browser.";
      }
      btn.disabled = false;
    });
  }
  const ready = new Promise(r => (document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", r) : r()));
  Promise.all([data, ready]).then(([a]) => { mountIntro(a); mountFinder(a); }).catch(() => {});
})();
