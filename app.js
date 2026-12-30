'use strict';
/*
  Nyårsquiz 2026. Ingen egen server: telefonerna pratar via öppna MQTT-reläer.
  Allt skickas till alla reläer samtidigt, så det räcker att ett fungerar.
    <rum>/s       spelets läge, skrivs bara av värden. Högst v gäller.
    <rum>/p/<id>  en spelare med alla sina svar, skrivs av spelaren själv. Högst s gäller.
  Varje meddelande är hela läget och ligger kvar på reläet, så den som laddar om hittar tillbaka.
*/
const RELAYS = [
  ['wss://iot.coreflux.cloud:443/mqtt', { protocolVersion: 5 }],
  ['wss://broker.hivemq.com:8884/mqtt', { protocolVersion: 5 }],
  ['wss://public.cloud.shiftr.io', { protocolVersion: 4, username: 'public', password: 'public' }],
];
const ROOT = 'nyarsquiz26-b7k2/';
const TTL = 8 * 3600; // sekunder
const AVATARS = ['🐧', '🐒', '🐺', '🍓', '🐷', '🐦', '🍔', '🕶️', '🚀', '🥇', '🛶', '🥾', '🎤', '🥌', '👑', '🪩'];
const TEST_LJUD = 'https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview221/v4/97/8e/ec/978eec43-6868-f145-ed28-4954a2fcc910/mzaf_3296480143915304682.plus.aac.p.m4a'; // ABBA – Happy New Year

const ROUNDS = window.QUIZ;
const QS = ROUNDS.flatMap((r, ri) => r.q.map((q, k) => ({ d: 25, ...q, ri, first: k === 0 })));

const $ = (s) => document.querySelector(s);
const app = $('#app'), bar = $('#bar'), dlg = $('#dlg'), ljud = $('#ljud');
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const rid = (n, abc) => Array.from(crypto.getRandomValues(new Uint32Array(n)), (x) => abc[x % abc.length]).join('');
const tal = (x) => Number(x).toLocaleString('sv-SE', { maximumFractionDigits: 2 });

/** Bygger element. Text sätts alltid som text, aldrig som HTML: namn kommer från andra telefoner. */
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
    else if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat(9).filter((x) => x != null && x !== false));
  return e;
}
const knapp = (cls, text, fn, extra) => el('button', { type: 'button', class: cls, on: { click: fn }, ...extra }, text);

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem('nyq.' + k)); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem('nyq.' + k) : localStorage.setItem('nyq.' + k, JSON.stringify(v)); } catch { /* privat läge */ } },
};

/* ---------- Tillstånd ---------- */
const me = store.get('me') || { id: rid(10, 'abcdefghijkmnpqrstuvwxyz23456789'), n: '', a: AVATARS[Math.random() * AVATARS.length | 0] };
let room = null;      // rumskod
let S = null;         // spelets läge
let P = {};           // spelare per id
let my = null;        // { g, ans } mina svar, eller null om jag inte spelar
let qStart = 0;       // när den här telefonen visade frågan
let net = null, netOk = false, joinedAt = 0;
const isHost = () => !!S && S.host === me.id;
const players = () => Object.values(P).filter((p) => !(S?.x || []).includes(p.id));

function save() {
  store.set('me', me);
  store.set('spel', room ? { room, S, my, qStart, at: Date.now() } : null);
}

/* ---------- Nät ---------- */
function connect(code) {
  const base = ROOT + code + '/', mine = new Map(), subs = [];
  const opts = (v5) => ({ retain: true, qos: 1, ...(v5 ? { properties: { messageExpiryInterval: TTL } } : {}) });
  for (const [url, o] of RELAYS) {
    const c = mqtt.connect(url, { clientId: 'nyq' + rid(14, 'abcdefghijkmnpqrstuvwxyz23456789'), clean: true, keepalive: 20, reconnectPeriod: 1500, connectTimeout: 7000, ...o });
    const v5 = o.protocolVersion === 5;
    c.on('connect', () => {
      c.subscribe(base + '#', { qos: 1 });
      for (const [t, p] of mine) c.publish(base + t, p, opts(v5));
      status();
    });
    c.on('close', status);
    c.on('error', () => {});
    c.on('message', (t, p, k) => { if (net === self) onMsg(t.slice(base.length), p.toString(), k.retain); });
    subs.push([c, v5]);
  }
  function status() { if (net === self) { netOk = subs.some(([c]) => c.connected); } }
  const self = {
    pub(t, obj) {
      const p = obj === null ? '' : JSON.stringify(obj);
      obj === null ? mine.delete(t) : mine.set(t, p);
      for (const [c, v5] of subs) if (c.connected) c.publish(base + t, p, opts(v5));
    },
    forget(t) { mine.delete(t); },
    wake() { for (const [c] of subs) if (!c.connected) c.reconnect(); },
    close() { for (const [c] of subs) c.end(false); },
    up: () => subs.filter(([c]) => c.connected).length,
  };
  return self;
}

const cleanName = (n) => String(n ?? '').replace(/[\u0000-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 14);

function cleanPlayer(id, p) {
  const ans = {};
  for (const [k, v] of Object.entries(p.ans || {})) if (QS[k] && Array.isArray(v) && v.every(Number.isFinite)) ans[k] = [v[0], v[1]];
  return { id, n: cleanName(p.n) || 'Anonym', a: AVATARS.includes(p.a) ? p.a : '🪩', g: p.g, s: +p.s || 0, ans };
}

function onMsg(topic, text, retained) {
  if (topic === 's') {
    if (!text) { if (S && !isHost() && S.ph !== 'end') leave('Värden avslutade spelet.'); return; }
    let s; try { s = JSON.parse(text); } catch { return; }
    if (!s || !Number.isFinite(s.v) || typeof s.host !== 'string' || (S && s.v <= S.v)) return;
    apply(s, retained);
  } else if (topic.startsWith('p/')) {
    const id = topic.slice(2);
    if (!/^[a-z0-9]{10}$/.test(id)) return;
    if (!text) { id === me.id ? net.forget(topic) : delete P[id]; return refresh(); }
    let p; try { p = cleanPlayer(id, JSON.parse(text)); } catch { return; }
    if (P[id] && p.s <= P[id].s) return;
    if (id === me.id && my) { if (p.g === my.g) my.ans = { ...p.ans, ...my.ans }; return; }
    P[id] = p;
    refresh();
  }
}

function sendMe() {
  if (!my) return;
  const p = { n: me.n, a: me.a, g: my.g, s: Math.max(Date.now(), (P[me.id]?.s || 0) + 1), ans: my.ans };
  P[me.id] = cleanPlayer(me.id, p);
  net.pub('p/' + me.id, p);
}

/** Tar emot ett nyare läge, från värden eller från mig själv om jag är värd. */
function apply(s, retained) {
  const old = S, wasHost = isHost();
  S = s;
  if (wasHost && !isHost()) net.forget('s');
  if (wasHost !== isHost() && dlg.open) dlg.close(); // menyn ser olika ut för värd och spelare
  if (my && my.g !== S.g) { my = { g: S.g, ans: {} }; sendMe(); }
  const ny = !old || old.ph !== S.ph || old.i !== S.i || old.g !== S.g || wasHost !== isHost();
  if (S.ph === 'q' && (!old || old.ph !== 'q' || old.i !== S.i || old.g !== S.g)) {
    // Den som kommer in sent får bara den tid som är kvar.
    qStart = Date.now() - (retained ? clamp(Date.now() - S.t0, 0, 1e6) : 0);
  }
  save();
  ny ? render() : refresh();
}

/* ---------- Värdens logik ---------- */
function setS(patch) {
  const s = { ...S, ...patch, v: S.v + 1 };
  net.pub('s', s);
  apply(s, false);
}

const prick = (q, v) => Math.abs(v - q.a) <= q.step / 2 + 1e-9;
function points(q, a, dur) {
  if (!a) return 0;
  const x = q.x2 ? 2 : 1;
  if (q.t === 'num') return prick(q, a[0]) ? 1000 * x : Math.round(1000 * x * Math.max(0, 1 - Math.abs(a[0] - q.a) / q.tol));
  return a[0] === q.a ? Math.round((500 + 500 * (1 - clamp(a[1] / dur, 0, 1))) * x) : 0;
}

/** Räknar om allt från början varje gång, så sena svar kommer med. */
function scores(upTo) {
  const sc = {};
  for (const p of players()) {
    let tot = 0, last = 0;
    if (p.g === S.g) for (let i = 0; i <= upTo; i++) tot += last = points(QS[i], p.ans[i], QS[i].d * 1000);
    sc[p.id] = [tot, last];
  }
  return sc;
}

function next() {
  if (!isHost()) return;
  const i = S.i;
  if (S.ph === 'lobby') return setS({ ph: 'round', i: 0 });
  if (S.ph === 'round') return ask(i);
  if (S.ph === 'q') return setS({ ph: 'rev', sc: scores(i) });
  if (S.ph === 'rev') {
    if (i === QS.length - 1) return finish();
    return QS[i + 1].first ? setS({ ph: 'round', i: i + 1 }) : ask(i + 1);
  }
}
function ask(i) {
  const m = QS[i].m;
  if (m?.k === 'audio') play(m); // måste ske direkt i klicket, annars stoppar iPhone ljudet
  setS({ ph: 'q', i, t0: Date.now() });
}
function finish() {
  const nm = {};
  for (const p of players()) nm[p.id] = [p.n, p.a];
  setS({ ph: 'end', sc: scores(QS.length - 1), nm });
  // Namnen följer med i slutställningen, så spelarnas egna meddelanden kan tas bort från reläerna.
  const g = S.g;
  setTimeout(() => { if (isHost() && S.ph === 'end' && S.g === g) for (const id of Object.keys(P)) net.pub('p/' + id, null); }, 20000);
}

/* ---------- Ljud ---------- */
let spelas = null;
function play(m) {
  spelas = m;
  ljud.src = m.src;
  ljud.onerror = async () => { // adressen kan ha bytts ut: slå upp låten på nytt
    if (!m.id || m.retried) return;
    m.retried = true;
    try {
      const r = await (await fetch(`https://itunes.apple.com/lookup?id=${m.id}&country=se`)).json();
      if (r.results?.[0]?.previewUrl && spelas === m) { ljud.src = r.results[0].previewUrl; await ljud.play(); }
    } catch { /* knappen finns kvar */ }
  };
  ljud.play().catch(() => {});
}
function stopp() { ljud.pause(); spelas = null; }
function ljudläge() {
  const on = !ljud.paused && !ljud.ended;
  document.querySelectorAll('.skiva').forEach((e) => e.classList.toggle('spelar', on || !isHost()));
  document.querySelectorAll('[data-spela]').forEach((b) => { b.textContent = on ? 'Pausa' : (isHost() ? 'Spela' : 'Spela även här'); });
}
for (const ev of ['play', 'pause', 'ended']) ljud.addEventListener(ev, ljudläge);

/* ---------- Media ---------- */
function media(m) {
  if (!m) return null;
  if (m.k === 'img') return el('div', { class: 'media' }, el('img', { src: m.src, alt: m.alt }));
  if (m.k === 'video') {
    const p = new URLSearchParams({ autoplay: 1, mute: isHost() ? 0 : 1, playsinline: 1, rel: 0, ...(m.s ? { start: m.s } : {}) });
    return el('div', { class: 'media' }, el('iframe', { src: `https://www.youtube-nocookie.com/embed/${m.id}?${p}`, title: 'Videoklipp', allow: 'autoplay; encrypted-media; fullscreen; picture-in-picture', allowfullscreen: true, referrerpolicy: 'strict-origin-when-cross-origin' }));
  }
  return el('div', { class: 'skiva' }, el('div', { class: 'vinyl' }), el('div', {},
    el('p', {}, isHost() ? 'Höj volymen!' : 'Lyssna – den spelas på värdens telefon.'),
    knapp('', 'Spela', () => (!ljud.paused && spelas === m ? ljud.pause() : spelas === m && ljud.src && !ljud.ended ? ljud.play().catch(() => {}) : play(m)), { 'data-spela': true })));
}
const kredd = (m, länk) => m?.by && el('p', { class: 'kredd' }, 'Foto: ', länk ? el('a', { href: m.url, target: '_blank', rel: 'noopener' }, m.by) : m.by, ', ' + m.lic);

/* ---------- Skärmar ---------- */
function färg(r) {
  document.body.style.setProperty('--bg', r ? r.bg : '#ff6fae');
  document.body.style.setProperty('--fg', r ? r.fg : '#1a1410');
  $('meta[name=theme-color]').content = r ? r.bg : '#ff6fae';
}
function visa(...kids) { app.replaceChildren(...kids.flat().filter(Boolean)); scrollTo(0, 0); }

function kvarAvÅret() {
  const ms = new Date(2027, 0, 1) - Date.now();
  if (ms <= 0) return 'Gott nytt 2027!';
  const m = Math.ceil(ms / 6e4), t = Math.floor(m / 60);
  return t >= 48 ? `${Math.floor(t / 24)} dagar kvar av 2026` : `${t ? t + ' h ' : ''}${m % 60} min kvar av 2026`;
}
const ballonger = (s) => el('div', { class: 'ballong', role: 'img', 'aria-label': s }, [...s].map((c, i) => el('span', { style: `--c:${['#fff', '#ffc913', '#d6243b', '#2142e8'][i]}`, 'aria-hidden': 'true' }, c)));

function hem(msg) {
  färg(); bar.hidden = true; document.body.classList.remove('vard');
  const kod = koden();
  visa(ballonger('2026'),
    el('div', { class: 'hem' },
      el('h1', {}, 'Nyårsquiz'),
      el('p', {}, '25 frågor om allt som gick viralt i år.'),
      el('p', { style: 'font-weight:800' }, kvarAvÅret()),
      msg && el('p', { class: 'kort', role: 'alert' }, msg)),
    el('div', { class: 'mitt', style: 'justify-content:flex-end;gap:10px' },
      knapp('pri', kod ? `Gå med i ${kod}` : 'Gå med i ett spel', () => profil(false)),
      knapp('sek', 'Starta ett nytt spel', () => profil(true))));
}
const koden = () => { const h = location.hash.slice(1).toUpperCase(); return /^[A-Z]{4}$/.test(h) ? h : ''; };

function profil(värd) {
  färg();
  const kod = koden();
  const namn = el('input', { class: 'falt', id: 'namn', maxlength: 14, autocomplete: 'off', enterkeyhint: 'go', placeholder: 'Ditt namn' });
  namn.value = me.n;
  const kodf = el('input', { class: 'falt kod', id: 'kod', maxlength: 4, autocomplete: 'off', autocapitalize: 'characters', placeholder: 'KODEN' });
  kodf.value = kod;
  const med = el('input', { type: 'checkbox', id: 'med', checked: true });
  const fel = el('p', { role: 'alert', style: 'font-weight:800' });
  const av = el('div', { class: 'avv', role: 'group', 'aria-label': 'Välj figur' }, AVATARS.map((a) => knapp('', a, (e) => {
    me.a = a; av.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b === e.currentTarget));
  }, { 'aria-pressed': a === me.a, 'aria-label': 'Figur ' + a })));
  const go = (e) => {
    e.preventDefault();
    me.n = cleanName(namn.value);
    const c = kodf.value.trim().toUpperCase();
    if (!me.n) { fel.textContent = 'Skriv ett namn först.'; return namn.focus(); }
    if (!värd && !/^[A-Z]{4}$/.test(c)) { fel.textContent = 'Koden är fyra bokstäver.'; return kodf.focus(); }
    värd ? start(med.checked) : join(c);
  };
  visa(el('form', { class: 'mitt', novalidate: true, on: { submit: go } },
    el('h1', {}, värd ? 'Du är värd' : 'Häng med!'),
    !värd && el('div', {}, el('label', { for: 'kod' }, 'Spelkod'), kodf),
    el('div', {}, el('label', { for: 'namn' }, 'Namn'), namn),
    el('div', {}, el('label', {}, 'Figur'), av),
    värd && el('label', { class: 'kryss', for: 'med' }, med, 'Jag vill spela med själv också'),
    fel,
    el('button', { class: 'pri', type: 'submit' }, värd ? 'Öppna spelet' : 'Gå med'),
    knapp('txt', 'Tillbaka', () => hem())));
}

function enter(code) {
  net?.close();
  room = code; S = null; P = {}; netOk = false; joinedAt = Date.now();
  history.replaceState(null, '', '#' + code);
  net = connect(code);
  vaken();
}
function start(spelar) {
  enter(rid(4, 'ABDEFHJKLMNPRTUVXY'));
  const g = rid(6, 'abcdefghjkmnpqrstuvwxyz');
  my = spelar ? { g, ans: {} } : null;
  S = { v: 0, g, host: me.id, ph: 'lobby', i: 0, t0: 0, sc: {}, x: [] };
  if (my) sendMe();
  setS({});
  render();
}
function join(code) {
  enter(code);
  my = { g: null, ans: {} };
  sendMe(); save(); väntar();
}
function väntar() {
  färg();
  visa(el('div', { class: 'mitt', style: 'text-align:center' }, el('h1', {}, 'Letar efter spelet …'), el('p', {}, 'Kod ' + room)));
  const r = room;
  setTimeout(() => { if (!S && room === r) { leave(netOk ? `Hittar inget spel med koden ${r}. Kolla koden med värden.` : 'Får ingen kontakt. Kolla nätet och försök igen.'); } }, 9000);
}
function leave(msg) {
  if (net) {
    net.pub('p/' + me.id, null);
    const n = net; net = null; setTimeout(() => n.close(), 600);
  }
  stopp(); room = null; S = null; my = null; P = {}; save();
  if (dlg.open) dlg.close();
  history.replaceState(null, '', location.pathname);
  hem(msg);
}
/** Värden är klar: ta bort allt från reläerna. */
function städa() {
  for (const id of Object.keys(P)) net.pub('p/' + id, null);
  net.pub('s', null);
  leave();
}

const länken = () => location.origin + location.pathname + '#' + room;
function qr() {
  const q = qrcode(0, 'M'); q.addData(länken()); q.make();
  const n = q.getModuleCount(), c = el('canvas', { class: 'qr', width: n + 4, height: n + 4, role: 'img', 'aria-label': 'QR-kod till spelet' }), x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, n + 4, n + 4); x.fillStyle = '#1a1410';
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (q.isDark(r, k)) x.fillRect(k + 2, r + 2, 1, 1);
  return c;
}
async function dela(e) {
  const b = e.currentTarget, d = { title: 'Nyårsquiz 2026', text: `Häng med i nyårsquizet! Kod: ${room}`, url: länken() };
  try {
    if (navigator.share) return await navigator.share(d);
    await navigator.clipboard.writeText(d.url); b.textContent = 'Länken är kopierad';
  } catch { /* avbrutet */ }
}

function lobby() {
  färg();
  const v = isHost();
  visa(topp(v ? 'Du är värd' : 'Du är med!'),
    v ? el('div', { class: 'kort', style: 'display:grid;gap:8px;text-align:center' }, qr(), el('div', { class: 'kodstor' }, room), el('p', { class: 'lit' }, 'Skanna, eller öppna länken och skriv koden.'))
      : el('div', { style: 'text-align:center;padding:24px 0' }, el('div', { style: 'font-size:90px;line-height:1.1' }, me.a), el('h1', {}, me.n)),
    v && el('div', { class: 'rad' }, knapp('sek', 'Skicka länken', dela), knapp('sek', 'Testa ljudet', () => (ljud.paused ? play({ src: TEST_LJUD }) : stopp()))),
    el('p', { id: 'antal', style: 'font-weight:800' }),
    el('div', { class: 'folk', id: 'folk' }),
    v && el('p', { class: 'lit' }, 'Tryck på ett namn för att ta bort det. Ha din telefon öppen under hela spelet.'),
    !v && el('p', {}, 'Luta dig tillbaka. Det börjar när värden trycker på start.'));
}

function topp(text, tid) {
  return el('div', { class: 'topp' }, el('span', {}, text), tid && el('div', { class: 'tid' }, el('i', { id: 'tid' })), tid && el('span', { class: 'sek-kvar', id: 'kvar' }),
    knapp('meny', '⋯', meny, { 'aria-label': 'Meny' }));
}

const rank = () => {
  const nm = (id) => S.nm?.[id] ? { n: cleanName(S.nm[id][0]) || 'Anonym', a: AVATARS.includes(S.nm[id][1]) ? S.nm[id][1] : '🪩' } : P[id] || { n: 'Anonym', a: '🪩' };
  const l = Object.entries(S.sc || {}).map(([id, [t, l]]) => ({ id, t: +t || 0, l: +l || 0, ...{ n: nm(id).n, a: nm(id).a } })).sort((a, b) => b.t - a.t || a.n.localeCompare(b.n, 'sv'));
  l.forEach((x, i) => { x.pl = i && l[i - 1].t === x.t ? l[i - 1].pl : i + 1; });
  return l;
};
function lista(max, vinst) {
  const r = rank(), show = r.slice(0, max), jag = r.find((x) => x.id === me.id);
  if (jag && !show.includes(jag)) show.push(jag);
  return el('ol', { class: 'lista' }, show.map((x) => el('li', { class: x.id === me.id ? 'jag' : '' },
    el('span', { class: 'pl' }, x.pl), el('span', {}, x.a), el('span', { class: 'nm' }, x.n), vinst && x.l > 0 && el('small', {}, '+' + tal(x.l)), el('span', { class: 'po' }, tal(x.t)))));
}

function runda() {
  const q = QS[S.i], r = ROUNDS[q.ri];
  färg(r); stopp();
  visa(topp(q.ri < 4 ? `Runda ${q.ri + 1} av 4` : 'Final'),
    el('div', { class: 'mitt' }, el('h1', { style: 'font-size:clamp(46px,14vw,72px)' }, r.t), el('p', { style: 'font-size:20px;font-weight:700' }, r.sub),
      S.i > 0 && el('div', { style: 'display:grid;gap:10px;margin-top:10px' }, el('h2', {}, 'Ställningen'), lista(8))));
}

function fråga() {
  const q = QS[S.i];
  const tät = q.m && q.m.k !== 'audio' && q.o?.every((o) => o.length <= 16) ? ' tva' : '';
  färg(ROUNDS[q.ri]);
  if (q.m?.k !== 'audio' || (spelas && spelas !== q.m)) stopp();
  visa(topp(`${S.i + 1}/${QS.length}`, true), media(q.m), kredd(q.m), el('h2', {}, q.q),
    !my ? (q.t === 'num' ? null : el('div', { class: 'val' + tät }, q.o.map((o, k) => el('div', { class: 'sv' }, el('b', {}, 'ABCD'[k]), el('span', {}, o)))))
      : q.t === 'num' ? nummer(q) : el('div', { class: 'val' + tät, id: 'val' }, q.o.map((o, k) => el('button', { type: 'button', on: { click: () => svara(k) } }, el('b', {}, 'ABCD'[k]), el('span', {}, o)))),
    el('p', { class: 'lage', id: 'lage', role: 'status' }));
  låsning(); ljudläge(); tick();
}
function nummer(q) {
  const out = el('output', {}), r = el('input', { type: 'range', min: q.min, max: q.max, step: q.step, 'aria-label': 'Din gissning' });
  const set = (v) => { r.value = v; out.textContent = tal(r.value); };
  // Börjar längst ner och går inte att låsa orört, så att startläget aldrig ger poäng.
  const rör = (v) => { set(v); box.dataset.rort = 1; låsning(); };
  const steg = (d) => () => rör(clamp(+r.value + d * q.step, q.min, q.max));
  r.addEventListener('input', () => rör(r.value));
  set(my.ans[S.i]?.[0] ?? q.min);
  const box = el('div', { class: 'kort num', id: 'val' }, el('div', {}, out, el('div', { style: 'font-weight:700' }, q.unit)),
    el('div', { class: 'rad' }, knapp('', '−', steg(-1), { 'aria-label': 'Minska' }), r, knapp('', '+', steg(1), { 'aria-label': 'Öka' })),
    knapp('pri', 'Lås in gissningen', () => svara(+r.value)), el('p', { class: 'lit' }, 'Dra i reglaget. Ju närmare, desto fler poäng.'));
  return box;
}
const tidKvar = () => QS[S.i].d * 1000 - (Date.now() - qStart);
function svara(v) {
  if (S.ph !== 'q' || my.ans[S.i] || tidKvar() <= 0) return;
  my.ans[S.i] = [v, clamp(Date.now() - qStart, 0, QS[S.i].d * 1000)];
  sendMe(); save(); låsning(); refresh();
}
function låsning() {
  const box = $('#val'); if (!box) return;
  const a = my.ans[S.i], stängt = !!a || tidKvar() <= 0;
  document.body.classList.toggle('last', !!a);
  box.querySelectorAll('button,input').forEach((b) => { b.disabled = stängt || (QS[S.i].t === 'num' && b.matches('.pri') && !box.dataset.rort); });
  if (a && QS[S.i].t !== 'num') box.children[a[0]]?.classList.add('vald');
}

function facit() {
  const q = QS[S.i], a = my?.ans[S.i], fick = S.sc[me.id]?.[1] || 0;
  färg(ROUNDS[q.ri]);
  if (q.r || q.m?.k !== 'audio') stopp();
  const alla = players().filter((p) => p.g === S.g && p.ans[S.i]);
  const min = rank().find((x) => x.id === me.id);
  const rätt = q.t === 'num' ? fick > 0 : a?.[0] === q.a;
  visa(topp(`${S.i + 1}/${QS.length}`),
    my && el('div', { class: 'dom ' + (rätt ? 'ja' : 'nej'), role: 'status' },
      el('strong', {}, !a ? 'Inget svar' : q.t === 'num' ? (prick(q, a[0]) ? 'Mitt i prick!' : fick >= (q.x2 ? 1600 : 800) ? 'Nära!' : fick > 0 ? 'Inte illa' : 'Långt ifrån') : rätt ? 'Rätt!' : 'Fel'),
      el('span', { style: 'font-weight:800;text-align:right' }, '+' + tal(fick), min && el('br'), min && `Plats ${min.pl}`)),
    el('h2', {}, q.q),
    q.t === 'num'
      ? el('div', { class: 'kort num' }, el('div', {}, el('output', {}, tal(q.a)), el('div', { style: 'font-weight:700' }, q.unit)),
        el('ol', { class: 'lista' }, alla.sort((x, y) => Math.abs(x.ans[S.i][0] - q.a) - Math.abs(y.ans[S.i][0] - q.a)).slice(0, 5).map((p) => el('li', { style: 'background:#1a14100f' }, el('span', {}, p.a), el('span', { class: 'nm' }, p.n), el('span', { class: 'po' }, tal(p.ans[S.i][0]))))))
      : el('div', { class: 'val' }, q.o.map((o, k) => el('div', { class: 'sv ' + (k === q.a ? 'ratt' : 'fel') + (a?.[0] === k ? ' vald' : '') },
        el('b', {}, k === q.a ? '✓' : 'ABCD'[k]), el('span', {}, o), el('em', {}, alla.filter((p) => p.ans[S.i][0] === k).map((p) => p.a).join(''))))),
    q.m?.k === 'audio' && el('p', { style: 'font-weight:800' }, q.m.n, ' ', el('a', { href: `https://music.apple.com/se/song/${q.m.id}`, target: '_blank', rel: 'noopener', style: 'color:inherit;font-weight:700' }, 'Hela låten')),
    el('p', { class: 'fakta' }, q.f), media(q.r), !q.r && q.m?.k === 'img' && media(q.m), !q.r && kredd(q.m, true),
    el('h2', {}, 'Ställningen'), lista(5, true));
}

function slut() {
  färg(); document.body.classList.remove('last');
  const r = rank(), p = (k) => r[k] && el('div', { class: 'p' + (k + 1) }, el('span', {}, r[k].a), r[k].n, el('small', {}, tal(r[k].t) + ' p'), el('i', {}, r[k].pl));
  visa(topp('Slut!'), el('h1', { style: 'text-align:center' }, r[0] ? `Grattis ${r[0].n}!` : 'Slut!'),
    el('div', { class: 'pall' }, p(1) || el('span'), p(0) || el('span'), p(2) || el('span')), r.length > 3 && lista(99),
    el('h2', { style: 'text-align:center;margin-top:12px' }, kvarAvÅret()));
  konfetti();
}

function meny() {
  const v = isHost();
  const säker = (rubrik, text, ja, fn) => dlg.replaceChildren(el('div', { class: 'st' }, el('h2', {}, rubrik), el('p', {}, text), knapp('pri', ja, () => { dlg.close(); fn(); }), knapp('sek', 'Avbryt', () => dlg.close())));
  dlg.replaceChildren(el('div', { class: 'st', style: 'text-align:center' }, qr(), el('div', { class: 'kodstor' }, room), knapp('sek', 'Skicka länken', dela),
    v ? knapp('sek', 'Avsluta för alla', () => säker('Avsluta spelet?', 'Alla kastas ut och poängen raderas.', 'Ja, avsluta', städa))
      : [knapp('sek', 'Ta över som värd', () => säker('Ta över som värd?', 'Bra om värdens telefon har dött. Poängen följer med.', 'Ja, jag tar över', () => setS({ host: me.id }))),
        knapp('sek', 'Lämna spelet', () => säker('Lämna spelet?', 'Dina poäng försvinner.', 'Ja, lämna', () => leave()))],
    knapp('pri', 'Stäng', () => dlg.close())));
  dlg.showModal();
}

/* ---------- Rita om ---------- */
function render() {
  if (!S) return;
  document.body.classList.remove('last');
  document.body.dataset.ph = S.ph;
  ({ lobby, round: runda, q: fråga, rev: facit, end: slut }[S.ph] || lobby)();
  document.body.classList.toggle('vard', isHost());
  bar.hidden = !isHost();
  if (isHost()) värdbar();
  refresh();
}
function värdbar() {
  const text = { lobby: 'Starta quizet', round: 'Kör!', q: 'Visa svaret nu', rev: S.i === QS.length - 1 ? 'Visa vinnaren' : QS[S.i + 1]?.first ? 'Nästa runda' : 'Nästa fråga', end: 'Spela igen' }[S.ph];
  const b = knapp('', text, () => {
    b.disabled = true; // dubbeltryck ska inte hoppa över en fråga
    S.ph === 'end' ? setS({ g: rid(6, 'abcdefghjkmnpqrstuvwxyz'), ph: 'lobby', i: 0, sc: {}, nm: null }) : next();
  });
  if (S.ph === 'q' || S.ph === 'rev') { b.disabled = true; setTimeout(() => { b.disabled = false; }, 700); }
  bar.replaceChildren(el('div', { class: 'inre' }, el('span', { id: 'svarat' }), b, S.ph === 'end' && knapp('', 'Avsluta', städa)));
}
function refresh() {
  if (!S) return;
  const pl = players();
  if (S.ph === 'lobby' && $('#folk')) {
    const v = isHost(), key = pl.map((p) => p.id + p.n + p.a).join();
    $('#antal').textContent = pl.length === 1 ? '1 spelare är med' : `${pl.length} spelare är med`;
    if ($('#folk').dataset.key !== key) {
      const har = new Set([...$('#folk').children].map((e) => e.dataset.id));
      $('#folk').dataset.key = key;
      $('#folk').replaceChildren(...pl.map((p) => el(v ? 'button' : 'span', { type: v && 'button', 'data-id': p.id, style: har.has(p.id) && 'animation:none', on: v ? { click: () => p.id !== me.id && setS({ x: [...S.x, p.id] }) } : {} }, el('span', {}, p.a), p.n)));
    }
  }
  if (S.ph === 'q') {
    const n = pl.filter((p) => p.g === S.g && p.ans[S.i]).length, t = `${n} av ${pl.length} har svarat`;
    const l = $('#lage'), ute = tidKvar() <= 0;
    if (l) l.textContent = my?.ans[S.i] ? (n >= pl.length ? 'Alla har svarat!' : `Låst! ${t}`) : ute ? 'Tiden är ute!' : t;
    if ($('#svarat')) $('#svarat').textContent = t;
    if (isHost() && pl.length && n >= pl.length && !refresh.t) {
      const k = S.i; refresh.t = setTimeout(() => { refresh.t = 0; if (isHost() && S.ph === 'q' && S.i === k) next(); }, 1200);
    }
  }
  if (S.x?.includes(me.id) && !isHost()) leave('Värden tog bort dig från spelet.');
}

function tick() {
  if (S?.ph !== 'q') return;
  const kvar = tidKvar(), b = $('#tid'), k = $('#kvar');
  if (b) b.style.transform = `scaleX(${clamp(kvar / (QS[S.i].d * 1000), 0, 1)})`;
  if (k) { k.textContent = Math.max(0, Math.ceil(kvar / 1000)); k.classList.toggle('brått', kvar < 5500 && kvar > 0); }
  if (kvar <= 0 && !tick.done) { tick.done = true; låsning(); refresh(); }
  if (kvar > 0) tick.done = false;
  if (isHost() && kvar < -1500) next();
}
setInterval(tick, 200);

let nereSedan = 0;
setInterval(() => {
  const nere = !!net && !netOk;
  nereSedan = nere ? nereSedan || Date.now() : 0;
  $('#net').hidden = !(nere && Date.now() - Math.max(nereSedan, joinedAt) > 5000);
}, 1000);

/* ---------- Håll skärmen vaken ---------- */
let lås = null;
async function vaken() { try { if (room && navigator.wakeLock && document.visibilityState === 'visible') lås = await navigator.wakeLock.request('screen'); } catch { /* energisparläge */ } }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { net?.wake(); vaken(); } });
addEventListener('online', () => net?.wake());

/* ---------- Konfetti ---------- */
function konfetti() {
  if (matchMedia('(prefers-reduced-motion:reduce)').matches) return;
  const c = $('#konfetti'), x = c.getContext('2d'), W = c.width = innerWidth, H = c.height = innerHeight, slut = performance.now() + 6000;
  const bitar = Array.from({ length: 130 }, () => ({ x: Math.random() * W, y: -Math.random() * H, v: 2 + Math.random() * 3, r: Math.random() * 6, s: 6 + Math.random() * 8, f: ['#fff', '#ffc913', '#d6243b', '#2142e8', '#00694f'][Math.random() * 5 | 0] }));
  const id = konfetti.id = Symbol();
  (function rita(t) {
    x.clearRect(0, 0, W, H);
    if (konfetti.id !== id || t > slut || S?.ph !== 'end') return x.clearRect(0, 0, W, H);
    for (const b of bitar) {
      b.y += b.v; b.r += .08; if (b.y > H + 20) b.y = -20;
      x.save(); x.translate(b.x + Math.sin(b.y / 40) * 14, b.y); x.rotate(b.r); x.fillStyle = b.f; x.fillRect(-b.s / 2, -b.s / 4, b.s, b.s / 2 * Math.abs(Math.cos(b.r)) + 2); x.restore();
    }
    requestAnimationFrame(rita);
  })(performance.now());
}

/* ---------- Start: återuppta ett pågående spel om telefonen laddat om ---------- */
addEventListener('hashchange', () => { if (koden() && koden() !== room) { if (room) leave(); hem(); } });
(() => {
  const g = store.get('spel');
  if (g?.room && Date.now() - g.at < TTL * 1000 && (!koden() || koden() === g.room)) {
    enter(g.room);
    my = g.my;
    if (g.S) { S = g.S; qStart = g.qStart; if (isHost()) net.pub('s', S); }
    if (my) sendMe();
    S ? render() : väntar();
  } else hem();
})();
