'use strict';
/*
 * Radlers Werwolf – Server
 * Express liefert das Frontend aus, Socket.IO übernimmt die Echtzeit-Kommunikation.
 * Der Server ist die einzige Quelle der Wahrheit: Rollen, Leben/Tod, Tränke,
 * Liebespaar, Siegprüfung und Protokoll werden nur hier geführt.
 *
 * Aufbau für spätere Modi:
 *  - settings.modus = 'spielleiter' (jetzt) | 'automatisch' (später, ohne Spielleiter).
 *  - Jede Rolle beschreibt ihre Nachtaktion als Typ (role.aktion: opfer | zwei | zeigen | traenke | ziel).
 *    Der Spielleiter-Modus trägt diese Aktionen auf dem Spielleiter-Handy ein (Ereignis 'nightSet').
 *    Ein späterer Modus ohne Spielleiter kann dieselben Aktionen von den Spieler-Handys
 *    entgegennehmen und dieselben Funktionen (resolveNight, kill, checkWin) nutzen.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

// ------------------------------------------------------------------
// Konfiguration
// ------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const HOST_PIN = String(process.env.HOST_PIN || '').trim();
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 20;
const HUB_URL = /^https?:\/\/[^\s"'<>]+$/.test(String(process.env.HUB_URL || '')) ? String(process.env.HUB_URL) : '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CUSTOM_FILE = path.join(DATA_DIR, 'eigene-rollen.json');

const MIN_PLAYERS = 5;      // empfohlen ab 8
const REC_PLAYERS = 8;
const MAX_PLAYERS = 20;
const MAX_WAITING = 10;
const MAX_NAME = 20;
const MAX_ROLE_NAME = 30;
const MAX_TEXT = 300;
const MAX_CUSTOM_ROLES = 60;
const MAX_LOG = 300;

const ROOM_IDLE_MS = 4 * 60 * 60 * 1000;    // 4 h ohne jede Aktion -> löschen
const ROOM_EMPTY_MS = 20 * 60 * 1000;       // 20 min niemand verbunden -> löschen
const ADMIN_GRACE_MS = 90 * 1000;           // so lange darf der Spielleiter offline sein

const PIN_MAX_FAILS = 6;
const PIN_BLOCK_MS = 10 * 60 * 1000;

const SEITEN = ['dorf', 'woelfe', 'allein'];
const WANN = ['erste', 'jede', 'tod', 'tag', 'keine'];
const AKTIONEN = ['keine', 'ziel', 'zwei', 'zeigen', 'traenke', 'opfer'];
const CUSTOM_AKTIONEN = ['keine', 'ziel', 'zeigen'];
const ICONS = ['wolf', 'dorf', 'amor', 'seher', 'hexe', 'jaeger', 'maedchen', 'krug', 'brezel', 'fass', 'flasche', 'krone', 'schild', 'mond', 'schluessel', 'maske', 'blume', 'totenkopf', 'stern', 'auge'];
const GRUPPEN = ['standard', 'radler', 'eigen'];

// ------------------------------------------------------------------
// Hilfsfunktionen
// ------------------------------------------------------------------
const CONTROL_CHARS = new RegExp('[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]', 'g');

/** Text säubern: Steuerzeichen raus, Leerraum zusammenfassen, trimmen, kürzen. */
function cleanText(value, max) {
  let s = String(value == null ? '' : value).normalize('NFC').replace(CONTROL_CHARS, '');
  s = s.replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  if (chars.length > max) s = chars.slice(0, max).join('').trim();
  return s;
}
const norm = (s) => cleanText(s, 200).toLocaleLowerCase('de-DE');
const newId = (bytes = 6) => crypto.randomBytes(bytes).toString('hex');
const pick = (arr) => arr[crypto.randomInt(arr.length)];
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function pinMatches(input) {
  if (!HOST_PIN) return false;
  const a = crypto.createHash('sha256').update(String(input || '').trim()).digest();
  const b = crypto.createHash('sha256').update(HOST_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Empfohlene Anzahl Werwölfe (klassisch). */
function recommendedWolves(n) {
  if (n >= 16) return 4;
  if (n >= 12) return 3;
  if (n >= 8) return 2;
  return 1;
}

// ------------------------------------------------------------------
// Rollen
// ------------------------------------------------------------------
function cleanRole(r, custom) {
  const oneOf = (v, list, def) => (list.includes(v) ? v : def);
  const name = cleanText(r && r.name, MAX_ROLE_NAME);
  if (!name) return null;
  return {
    id: custom ? (/^eigen-[a-f0-9]{8}$/.test(String(r.id)) ? r.id : `eigen-${newId(4)}`) : cleanText(r.id, 30).replace(/[^a-z0-9-]/gi, '') || norm(name).replace(/[^a-z0-9]/g, ''),
    name,
    icon: oneOf(r.icon, ICONS, 'stern'),
    seite: oneOf(r.seite, SEITEN, 'dorf'),
    wann: oneOf(r.wann, WANN, 'keine'),
    aktion: oneOf(r.aktion, custom ? CUSTOM_AKTIONEN : AKTIONEN, 'keine'),
    reihenfolge: Number.isFinite(Number(r.reihenfolge)) ? Math.max(0, Math.min(99, Math.round(Number(r.reihenfolge)))) : 50,
    gruppe: custom ? (r.gruppe === 'radler' ? 'radler' : 'eigen') : oneOf(r.gruppe, GRUPPEN, 'standard'),
    beschreibung: cleanText(r.beschreibung, MAX_TEXT),
    faehigkeit: cleanText(r.faehigkeit, MAX_TEXT),
    ansage: cleanText(r.ansage, MAX_TEXT),
    custom: !!custom,
  };
}

function loadStandardRoles() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'rollen.json'), 'utf8'));
    const out = [];
    for (const r of Array.isArray(raw) ? raw : []) {
      const c = cleanRole(r, false);
      if (c && !out.some((x) => x.id === c.id)) out.push(c);
    }
    return out;
  } catch (err) {
    console.error('rollen.json konnte nicht gelesen werden:', err.message);
    return [];
  }
}
function loadCustomRoles() {
  try {
    if (!fs.existsSync(CUSTOM_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(CUSTOM_FILE, 'utf8'));
    return (Array.isArray(raw) ? raw : []).map((r) => cleanRole(r, true)).filter(Boolean);
  } catch (err) {
    console.error('Eigene Rollen konnten nicht gelesen werden:', err.message);
    return [];
  }
}
function saveCustomRoles() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = CUSTOM_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(customRoles.map(({ custom, ...r }) => r), null, 2), 'utf8');
    fs.renameSync(tmp, CUSTOM_FILE);
    return true;
  } catch (err) {
    console.error('Eigene Rollen konnten nicht gespeichert werden:', err.message);
    return false;
  }
}

const STD_ROLES = loadStandardRoles();
let customRoles = loadCustomRoles();
console.log(`${STD_ROLES.length} Standardrollen und ${customRoles.length} eigene Rollen geladen.`);
const allRoles = () => STD_ROLES.concat(customRoles);
const findRole = (id) => allRoles().find((r) => r.id === id);
const VILLAGER = 'dorf';
const WOLF = 'werwolf';

// ------------------------------------------------------------------
// Räume & Spieler
// ------------------------------------------------------------------
/** @type {Map<string, any>} */
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function newRoomCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function defaultSettings() {
  return {
    modus: 'spielleiter',
    hostPlays: false,
    auto: true,               // Rollenverteilung automatisch nach Empfehlung
    counts: {},               // Rolle -> Anzahl (ohne Dorfbewohner, die füllen auf)
    rules: {
      mixedLovers: true,      // gemischtes Liebespaar gewinnt nur zu zweit
      hunterOnPoison: true,   // Jäger schießt auch bei Gift
      witchSelfHeal: true,    // Hexe darf sich selbst heilen
      girlCaught: false,      // Spiegelmädchen kann erwischt werden
      revealOnDeath: true,    // Rolle beim Ausscheiden für alle aufdecken
    },
  };
}

function createRoom() {
  const now = Date.now();
  const room = {
    code: newRoomCode(),
    created: now,
    lastActive: now,
    emptySince: null,
    phase: 'lobby', // lobby | spiel | ende
    players: [],
    adminId: null,
    settings: defaultSettings(),
    game: null,
    gameNo: 0,
  };
  rooms.set(room.code, room);
  return room;
}

const BIER_IDS = new Set(['becks', 'krombacher', 'bitburger', 'warsteiner', 'paulaner', 'erdinger', 'veltins', 'radeberger', 'jever', 'franziskaner', 'augustiner', 'hasseroeder', 'rothaus', 'flens', 'spaten', 'loewenbraeu', 'tegernseer', 'stoertebeker', 'goesser', 'chiemseer', 'oettinger', 'stiegl', 'koenig', 'diebels', 'holsten', 'astra', 'koestritzer', 'wernesgruener', 'hackerpschorr', 'hofbraeu', 'ayinger', 'andechser', 'licher', 'einbecker', 'karlsberg', 'gaffel', 'frueh', 'schneider', 'zipfer']);
const cleanAvatar = (a) => (typeof a === 'string' && BIER_IDS.has(a) ? a : '');

function newPlayer(name, key, status, avatar) {
  return { id: newId(), key, name, avatar: cleanAvatar(avatar), status, connected: false, socketId: null, disconnectedAt: null };
}
const findPlayer = (room, id) => room.players.find((p) => p.id === id);
const nameTaken = (room, name, exceptId) =>
  room.players.some((p) => p.id !== exceptId && p.name.toLocaleLowerCase('de-DE') === name.toLocaleLowerCase('de-DE'));
function wouldPlay(room) {
  return room.players.filter((p) => p.status === 'active' && p.connected && (room.settings.hostPlays || p.id !== room.adminId));
}

/** Empfohlene Rollenverteilung für n Spieler (ohne Dorfbewohner). */
function recommendedCounts(n) {
  const c = { [WOLF]: recommendedWolves(n), seher: 1, hexe: 1, jaeger: 1 };
  if (n >= 7) c.amor = 1;
  if (n >= 10) c.maedchen = 1;
  for (const k of Object.keys(c)) if (!findRole(k)) delete c[k];
  return c;
}
function effectiveCounts(room, n) {
  const src = room.settings.auto ? recommendedCounts(n) : room.settings.counts;
  const out = {};
  for (const [id, v] of Object.entries(src)) if (id !== VILLAGER && findRole(id) && v > 0) out[id] = v;
  const special = Object.values(out).reduce((a, b) => a + b, 0);
  out[VILLAGER] = Math.max(0, n - special);
  return { counts: out, special };
}

// ------------------------------------------------------------------
// Spielablauf
// ------------------------------------------------------------------
const gp = (room, id) => room.game && room.game.players.find((x) => x.id === id);
const alive = (room) => room.game.players.filter((x) => x.alive && findPlayer(room, x.id));
const roleOf = (room, id) => { const x = gp(room, id); return x ? findRole(x.role) || { id: x.role, name: x.roleName, seite: x.seite } : null; };
const nameOf = (room, id) => { const p = findPlayer(room, id); if (p) return p.name; const x = gp(room, id); return x ? x.name : '?'; };
const timeLabel = (g) => (g.zeit === 'nacht' ? `Nacht ${g.nr}` : `Tag ${g.nr}`);

function log(room, text, secret) {
  const g = room.game;
  g.log.push({ t: Date.now(), zeit: timeLabel(g), text, secret: !!secret });
  if (g.log.length > MAX_LOG) g.log.shift();
}

function startGame(room) {
  const players = wouldPlay(room);
  room.players.forEach((p) => { if (p.status === 'active' && !p.connected) p.status = 'waiting'; });
  const n = players.length;
  const { counts, special } = effectiveCounts(room, n);
  if (special > n) return { error: `Es sind ${special} Sonderrollen gewählt, aber nur ${n} Mitspieler da.` };
  if (!counts[WOLF]) return { error: 'Es muss mindestens ein Werwolf im Spiel sein.' };
  const deck = [];
  for (const [id, v] of Object.entries(counts)) for (let i = 0; i < v; i++) deck.push(id);
  const roles = shuffle(deck);
  const order = shuffle(players);
  room.gameNo += 1;
  room.game = {
    no: room.gameNo,
    counts,
    players: order.map((p, i) => {
      const r = findRole(roles[i]);
      return { id: p.id, name: p.name, role: r.id, roleName: r.name, seite: r.seite, alive: true, cause: null, diedAt: null };
    }),
    zeit: 'nacht',
    nr: 1,
    step: 0,
    steps: [],
    night: null,
    potions: { heal: true, poison: true },
    lovers: null,
    pending: [],       // offene Fähigkeiten beim Tod (z. B. Jäger)
    deathsShown: [],   // Tote des letzten Morgens / der letzten Abstimmung
    morning: false,    // Morgen-Bildschirm (Tote verkünden)
    dayVoteDone: false,
    winner: null,
    log: [],
  };
  room.phase = 'spiel';
  log(room, `Spiel ${room.gameNo} beginnt mit ${n} Spielern: ` + Object.entries(counts).filter(([, v]) => v).map(([id, v]) => `${v}× ${findRole(id).name}`).join(', '));
  beginNight(room);
  return { ok: true };
}

/** Rollen, die gerade noch lebend im Spiel sind (für den Nachtablauf). */
function aliveRoleIds(room) {
  return new Set(alive(room).map((x) => x.role));
}

/** Baut die Schritte der Nacht aus den Rollen im Spiel. */
function buildNightSteps(room) {
  const g = room.game;
  const living = aliveRoleIds(room);
  const inGame = new Set(g.players.map((x) => x.role));
  const steps = [{ key: 'start', kind: 'start', title: 'Die Nacht beginnt', ansage: `Es wird Nacht im Dorf. Alle schließen die Augen. 🌙` }];
  const roles = allRoles()
    .filter((r) => inGame.has(r.id) && r.wann !== 'keine' && r.wann !== 'tod' && r.wann !== 'tag')
    .filter((r) => r.wann === 'jede' || (r.wann === 'erste' && g.nr === 1))
    .sort((a, b) => a.reihenfolge - b.reihenfolge);
  for (const r of roles) {
    const dead = !living.has(r.id);
    if (r.id === 'amor') {
      steps.push({ key: 'amor', kind: 'zwei', role: r.id, title: r.name, ansage: r.ansage, dead });
      continue;
    }
    if (r.aktion === 'opfer') {
      let ansage = r.ansage;
      if (inGame.has('maedchen') && living.has('maedchen')) ansage += ' (Das Spiegelmädchen darf jetzt vorsichtig blinzeln.)';
      steps.push({ key: r.id, kind: 'opfer', role: r.id, title: 'Werwölfe', ansage, dead });
      continue;
    }
    steps.push({ key: r.id, kind: r.aktion === 'keine' ? 'info' : r.aktion, role: r.id, title: r.name, ansage: r.ansage || `${r.name} erwacht … und schläft wieder ein.`, dead });
  }
  steps.push({ key: 'ende', kind: 'ende', title: 'Morgengrauen', ansage: 'Die Nacht ist vorbei. Gleich erwacht das Dorf.' });
  return steps;
}

function beginNight(room) {
  const g = room.game;
  g.zeit = 'nacht';
  g.step = 0;
  g.morning = false;
  g.deathsShown = [];
  g.night = { victim: null, heal: false, poison: null, seer: null, lovers: g.nr === 1 ? [] : null, targets: {} };
  g.steps = buildNightSteps(room);
  log(room, 'Die Nacht beginnt.');
}

/** Stirbt ein Spieler: Liebespaar und Fähigkeiten beim Tod berücksichtigen. */
function kill(room, id, cause) {
  const g = room.game;
  const x = gp(room, id);
  if (!x || !x.alive) return [];
  x.alive = false;
  x.cause = cause;
  x.diedAt = timeLabel(g);
  const out = [id];
  const CAUSE = { woelfe: 'von den Werwölfen gefressen', gift: 'von der Hexe vergiftet', abstimmung: 'vom Dorf hingerichtet', liebe: 'aus Liebeskummer gestorben', jaeger: 'vom Jäger erschossen', faehigkeit: 'durch eine Fähigkeit ausgeschieden', spielleiter: 'vom Spielleiter entfernt', verlassen: 'hat das Spiel verlassen' };
  log(room, `${x.name} (${x.roleName}) ist ${CAUSE[cause] || 'ausgeschieden'}.`);
  const r = findRole(x.role);
  if (r && r.wann === 'tod' && cause !== 'verlassen') {
    const allowed = !(r.id === 'jaeger' && cause === 'gift' && !room.settings.rules.hunterOnPoison);
    if (allowed) g.pending.push({ pid: id, role: r.id });
    else log(room, `${x.name} wurde vergiftet und darf als Jäger nicht mehr schießen.`);
  }
  if (g.lovers && g.lovers.includes(id)) {
    const other = g.lovers.find((l) => l !== id);
    const o = gp(room, other);
    if (o && o.alive) out.push(...kill(room, other, 'liebe'));
  }
  return out;
}

/** Wer hat gewonnen? null = Spiel läuft weiter. */
function checkWin(room) {
  const g = room.game;
  const living = g.players.filter((x) => x.alive);
  if (!living.length) return { side: 'niemand', text: 'Niemand hat überlebt.' };
  const wolves = living.filter((x) => x.seite === 'woelfe');
  const solos = living.filter((x) => x.seite === 'allein');
  const lovers = g.lovers || [];
  const loversAlive = lovers.length === 2 && lovers.every((id) => living.some((x) => x.id === id));
  const mixed = lovers.length === 2 && new Set(lovers.map((id) => gp(room, id).seite)).size > 1;
  // Gemischtes Liebespaar (Werwolf + Dorf) gewinnt, wenn es allein übrig ist
  if (room.settings.rules.mixedLovers && loversAlive && mixed && living.length === 2) {
    return { side: 'liebe', text: 'Das Liebespaar ist allein übrig und gewinnt gemeinsam! 💘' };
  }
  if (solos.length === 1 && living.length === 1) return { side: 'allein', text: `${solos[0].name} (${solos[0].roleName}) gewinnt allein!` };
  if (!wolves.length && !solos.length) return { side: 'dorf', text: 'Alle Werwölfe sind besiegt – das Dorf gewinnt! 🌻' };
  const others = living.filter((x) => x.seite !== 'woelfe');
  if (!others.length) return { side: 'woelfe', text: 'Die Werwölfe haben das Dorf übernommen! 🐺' };
  return null;
}

function finishIfWon(room) {
  const g = room.game;
  if (g.pending.length) return false;
  const w = checkWin(room);
  if (!w) return false;
  g.winner = w;
  room.phase = 'ende';
  log(room, `Spielende: ${w.text}`);
  return true;
}

/** Morgen: Nacht auflösen. */
function resolveNight(room) {
  const g = room.game;
  const n = g.night;
  const died = [];
  if (n.victim) {
    if (n.heal) log(room, `Die Hexe hat ${nameOf(room, n.victim)} mit dem Heiltrank gerettet.`, true);
    else died.push(...kill(room, n.victim, 'woelfe'));
  } else {
    log(room, 'Die Werwölfe haben in dieser Nacht niemanden gefressen.', true);
  }
  if (n.poison) died.push(...kill(room, n.poison, 'gift'));
  for (const [roleId, t] of Object.entries(n.targets)) {
    if (t && t.target && t.kills) died.push(...kill(room, t.target, 'faehigkeit'));
    else if (t && t.target) log(room, `${findRole(roleId) ? findRole(roleId).name : roleId} hat ${nameOf(room, t.target)} gewählt.`, true);
  }
  g.zeit = 'tag';
  g.morning = true;
  g.dayVoteDone = false;
  g.deathsShown = [...new Set(died)];
  log(room, died.length ? `Das Dorf erwacht. Gestorben: ${g.deathsShown.map((id) => nameOf(room, id)).join(', ')}.` : 'Das Dorf erwacht. Niemand ist gestorben.');
  finishIfWon(room);
}

function onPlayerGone(room, pid) {
  if (room.phase !== 'spiel' || !room.game) return;
  const x = gp(room, pid);
  if (x && x.alive) {
    kill(room, pid, 'verlassen');
    finishIfWon(room);
  }
}

// ------------------------------------------------------------------
// Sicht eines einzelnen Spielers (nur das, was er sehen darf!)
// ------------------------------------------------------------------
const publicRole = (r) => r && ({ id: r.id, name: r.name, icon: r.icon, seite: r.seite, wann: r.wann, aktion: r.aktion, reihenfolge: r.reihenfolge, gruppe: r.gruppe, beschreibung: r.beschreibung, faehigkeit: r.faehigkeit, ansage: r.ansage, custom: r.custom });

function viewFor(room, p) {
  const isAdmin = room.adminId === p.id;
  const s = room.settings;
  const playing = wouldPlay(room).length;
  const eff = effectiveCounts(room, Math.max(playing, 1));
  const v = {
    code: room.code,
    phase: room.phase,
    hub: HUB_URL,
    me: { id: p.id, name: p.name, avatar: p.avatar || '', status: p.status, isAdmin },
    players: room.players.map((x) => ({ id: x.id, name: x.name, avatar: x.avatar || '', connected: x.connected, status: x.status, isAdmin: x.id === room.adminId })),
    limits: { min: MIN_PLAYERS, rec: REC_PLAYERS, max: MAX_PLAYERS, name: MAX_NAME, roleName: MAX_ROLE_NAME, text: MAX_TEXT },
    settings: { ...s, playing, recWolves: recommendedWolves(playing), effective: eff.counts, special: eff.special },
    roles: allRoles().map(publicRole),
    icons: ICONS,
  };
  const g = room.game;
  if (!g || room.phase === 'lobby') return v;

  const mine = gp(room, p.id);
  const ended = room.phase === 'ende';
  const seeAll = isAdmin || ended;
  v.game = {
    no: g.no,
    zeit: g.zeit,
    nr: g.nr,
    morning: g.morning,
    winner: g.winner,
    deaths: g.deathsShown.map((id) => ({ id, name: nameOf(room, id), role: s.rules.revealOnDeath || seeAll ? gp(room, id).role : null })),
    players: g.players.map((x) => ({
      id: x.id,
      name: nameOf(room, x.id),
      alive: x.alive,
      diedAt: x.diedAt,
      role: seeAll || (!x.alive && s.rules.revealOnDeath) ? x.role : null,
      cause: seeAll ? x.cause : null,
      lover: seeAll && g.lovers ? g.lovers.includes(x.id) : false,
    })),
    counts: g.counts,
  };
  if (mine) {
    const r = roleOf(room, p.id);
    v.game.mine = { role: r.id, alive: mine.alive, cause: mine.cause };
    if (g.lovers && g.lovers.includes(p.id)) v.game.mine.lover = nameOf(room, g.lovers.find((l) => l !== p.id));
    if (r.seite === 'woelfe') v.game.mine.mates = g.players.filter((x) => x.id !== p.id && x.seite === 'woelfe').map((x) => nameOf(room, x.id));
  }
  if (isAdmin) {
    v.game.host = {
      steps: g.steps,
      step: g.step,
      night: g.night,
      potions: g.potions,
      lovers: g.lovers,
      pending: g.pending.map((x) => ({ ...x, name: nameOf(room, x.pid) })),
      dayVoteDone: g.dayVoteDone,
      log: g.log,
      wolvesMajority: (() => { const l = g.players.filter((x) => x.alive); const w = l.filter((x) => x.seite === 'woelfe').length; return w > 0 && w >= l.length - w; })(),
    };
  }
  if (ended) v.game.log = g.log;
  return v;
}

// ------------------------------------------------------------------
// Server
// ------------------------------------------------------------------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  next();
});
app.get('/healthz', (req, res) => { res.set('Access-Control-Allow-Origin', '*'); res.json({ ok: true, rooms: rooms.size }); });
app.get('/qr/:code.svg', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  if (code.length !== 4) return res.status(400).end();
  const host = String(req.get('host') || '').replace(/[^a-zA-Z0-9.:-]/g, '');
  const url = `${req.protocol}://${host}/?raum=${code}`;
  try {
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0b0f17', light: '#ffffff' } });
    res.type('image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(svg);
  } catch (err) {
    res.status(500).end();
  }
});
app.get('/config.json', (req, res) => res.set('Cache-Control', 'no-cache').json({ hub: HUB_URL }));
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders(res, filePath) { if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-cache'); },
}));

const server = http.createServer(app);
const io = new Server(server, { pingInterval: 20000, pingTimeout: 25000, maxHttpBufferSize: 64000 });

function sync(room) {
  room.lastActive = Date.now();
  for (const p of room.players) if (p.connected && p.socketId) io.to(p.socketId).emit('state', viewFor(room, p));
}
function syncAllLobbies() { for (const room of rooms.values()) if (room.phase === 'lobby') sync(room); }

function deleteRoom(room, reason) {
  for (const p of room.players) {
    if (p.socketId) {
      io.to(p.socketId).emit('roomClosed', { reason });
      const s = io.sockets.sockets.get(p.socketId);
      if (s) s.data = {};
    }
  }
  rooms.delete(room.code);
}
function pickNewAdmin(room) {
  const cands = room.players.filter((p) => p.connected && p.id !== room.adminId);
  if (!cands.length) return false;
  room.adminId = pick(cands).id;
  return true;
}
function removePlayer(room, pid) {
  const idx = room.players.findIndex((p) => p.id === pid);
  if (idx < 0) return;
  const [p] = room.players.splice(idx, 1);
  if (p.socketId) { const s = io.sockets.sockets.get(p.socketId); if (s) s.data = {}; }
  if (!room.players.length) { rooms.delete(room.code); return; }
  if (room.adminId === pid && !pickNewAdmin(room)) room.adminId = pick(room.players).id;
  onPlayerGone(room, pid);
  sync(room);
}
function attach(socket, room, p) {
  if (p.socketId && p.socketId !== socket.id) {
    const old = io.sockets.sockets.get(p.socketId);
    if (old) { old.data = {}; old.emit('replaced'); }
  }
  detach(socket);
  p.socketId = socket.id;
  p.connected = true;
  p.disconnectedAt = null;
  room.emptySince = null;
  socket.data = { code: room.code, pid: p.id };
}
function detach(socket) {
  const { code, pid } = socket.data || {};
  if (!code) return;
  const room = rooms.get(code);
  socket.data = {};
  if (!room) return;
  const p = findPlayer(room, pid);
  if (p && p.socketId === socket.id) {
    p.connected = false;
    p.socketId = null;
    p.disconnectedAt = Date.now();
    if (!room.players.some((x) => x.connected)) room.emptySince = Date.now();
    sync(room);
  }
}

const pinFails = new Map();
function clientIp(socket) {
  const xf = socket.handshake.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return socket.handshake.address || 'unknown';
}
const VALID_KEY = /^[A-Za-z0-9_-]{8,64}$/;

io.on('connection', (socket) => {
  socket.data = socket.data || {};
  let bucket = 30;
  let lastRefill = Date.now();
  const rateOk = () => {
    const now = Date.now();
    bucket = Math.min(30, bucket + ((now - lastRefill) / 1000) * 10);
    lastRefill = now;
    if (bucket < 1) return false;
    bucket -= 1;
    return true;
  };
  const on = (event, handler) => {
    socket.on(event, (data, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!rateOk()) return reply({ error: 'Zu viele Aktionen – kurz durchatmen 🙂' });
      try {
        reply(handler(data && typeof data === 'object' ? data : {}) || { ok: true });
      } catch (err) {
        console.error(`Fehler bei ${event}:`, err);
        reply({ error: 'Interner Fehler – bitte nochmal versuchen.' });
      }
    });
  };
  const ctx = () => {
    const { code, pid } = socket.data || {};
    const room = code && rooms.get(code);
    const p = room && findPlayer(room, pid);
    if (!room || !p) return null;
    return { room, p, isAdmin: room.adminId === p.id, g: room.game };
  };
  const adminCtx = () => {
    const c = ctx();
    if (!c) return { error: 'Du bist in keinem Raum.' };
    if (!c.isAdmin) return { error: 'Nur der Spielleiter darf das.' };
    return c;
  };
  const gameCtx = () => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase !== 'spiel' || !c.g) return { error: 'Gerade läuft kein Spiel.' };
    return c;
  };
  const livingTarget = (c, id) => { const x = gp(c.room, id); return x && x.alive ? x : null; };

  // ---------- Raum erstellen / beitreten ----------
  on('createRoom', ({ name, pin, clientKey, avatar }) => {
    const ip = clientIp(socket);
    const f = pinFails.get(ip);
    if (f && f.until > Date.now()) return { error: 'Zu viele falsche PIN-Versuche. Bitte in ein paar Minuten nochmal.' };
    if (!HOST_PIN) return { error: 'Spiele erstellen ist deaktiviert: Auf dem Server ist keine HOST_PIN gesetzt.' };
    if (!pinMatches(pin)) {
      const cur = f && f.until > Date.now() ? f : { count: 0, until: 0 };
      cur.count += 1;
      if (cur.count >= PIN_MAX_FAILS) { cur.until = Date.now() + PIN_BLOCK_MS; cur.count = 0; }
      pinFails.set(ip, cur);
      return { error: 'Falsche Spielleiter-PIN.' };
    }
    pinFails.delete(ip);
    if (!VALID_KEY.test(String(clientKey || ''))) return { error: 'Ungültige Sitzung – bitte Seite neu laden.' };
    const nm = cleanText(name, MAX_NAME);
    if (!nm) return { error: 'Bitte gib deinen Namen ein.' };
    if (rooms.size >= MAX_ROOMS) return { error: 'Der Server ist gerade voll. Bitte später nochmal versuchen.' };
    const room = createRoom();
    const p = newPlayer(nm, clientKey, 'active', avatar);
    room.players.push(p);
    room.adminId = p.id;
    attach(socket, room, p);
    sync(room);
    return { ok: true, code: room.code };
  });

  on('joinRoom', ({ code, name, clientKey, avatar }) => {
    const c = String(code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    const room = rooms.get(c);
    if (!room) return { error: 'Diesen Raum gibt es nicht (mehr). Code prüfen!' };
    if (!VALID_KEY.test(String(clientKey || ''))) return { error: 'Ungültige Sitzung – bitte Seite neu laden.' };
    const nm = cleanText(name, MAX_NAME);
    if (!nm) return { error: 'Bitte gib deinen Namen ein.' };
    let p = room.players.find((x) => x.key === clientKey);
    if (p) {
      if (nm !== p.name && !nameTaken(room, nm, p.id) && room.phase === 'lobby') p.name = nm;
      if (avatar !== undefined) p.avatar = cleanAvatar(avatar);
      attach(socket, room, p);
      sync(room);
      return { ok: true, code: room.code, resumed: true };
    }
    const same = room.players.find((x) => x.name.toLocaleLowerCase('de-DE') === nm.toLocaleLowerCase('de-DE'));
    if (same) {
      if (same.connected) return { error: 'Dieser Name ist schon vergeben. Bitte wähle einen anderen.' };
      same.key = clientKey;
      if (avatar !== undefined) same.avatar = cleanAvatar(avatar);
      attach(socket, room, same);
      sync(room);
      return { ok: true, code: room.code, resumed: true };
    }
    const active = room.players.filter((x) => x.status === 'active').length;
    const waiting = room.players.length - active;
    let status = 'active';
    if (room.phase !== 'lobby' || active >= MAX_PLAYERS + 1) status = 'waiting';
    if (status === 'waiting' && waiting >= MAX_WAITING) return { error: 'Der Raum ist voll.' };
    p = newPlayer(nm, clientKey, status, avatar);
    room.players.push(p);
    attach(socket, room, p);
    sync(room);
    return { ok: true, code: room.code };
  });

  on('resume', ({ code, clientKey }) => {
    const c = String(code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    const room = rooms.get(c);
    if (!room) return { error: 'gone' };
    const p = room.players.find((x) => x.key === clientKey);
    if (!p || !VALID_KEY.test(String(clientKey || ''))) return { error: 'gone' };
    attach(socket, room, p);
    sync(room);
    return { ok: true, code: room.code };
  });

  on('leave', () => {
    const c = ctx();
    if (!c) return { ok: true };
    socket.data = {};
    removePlayer(c.room, c.p.id);
    return { ok: true };
  });

  on('kick', ({ pid }) => {
    const c = adminCtx();
    if (c.error) return c;
    if (pid === c.p.id) return { error: 'Du kannst dich nicht selbst entfernen.' };
    const target = findPlayer(c.room, pid);
    if (!target) return { error: 'Spieler nicht gefunden.' };
    if (target.socketId) io.to(target.socketId).emit('kicked');
    removePlayer(c.room, pid);
    return { ok: true };
  });

  // ---------- Lobby: Einstellungen ----------
  on('settings', (d) => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase === 'spiel') return { error: 'Einstellungen gehen nur zwischen den Spielen.' };
    const s = c.room.settings;
    if (typeof d.hostPlays === 'boolean') s.hostPlays = d.hostPlays;
    if (typeof d.auto === 'boolean') {
      if (!d.auto && s.auto) s.counts = recommendedCounts(wouldPlay(c.room).length);
      s.auto = d.auto;
    }
    if (d.count && typeof d.count === 'object') {
      const id = String(d.count.role);
      const n = Number(d.count.n);
      if (!findRole(id) || id === VILLAGER) return { error: 'Unbekannte Rolle.' };
      if (!Number.isInteger(n) || n < 0 || n > MAX_PLAYERS) return { error: 'Ungültige Anzahl.' };
      if (s.auto) { s.counts = recommendedCounts(wouldPlay(c.room).length); s.auto = false; }
      s.counts[id] = n;
    }
    if (d.rules && typeof d.rules === 'object') {
      for (const k of Object.keys(s.rules)) if (typeof d.rules[k] === 'boolean') s.rules[k] = d.rules[k];
    }
    sync(c.room);
    return { ok: true };
  });

  // ---------- Eigene Rollen (dauerhaft auf dem Server) ----------
  on('roleSave', (d) => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase === 'spiel') return { error: 'Rollen bearbeiten geht nur in der Lobby.' };
    const r = cleanRole({ ...d, id: d.id || undefined }, true);
    if (!r) return { error: 'Bitte einen Namen für die Rolle eingeben.' };
    if (!r.beschreibung && !r.faehigkeit) return { error: 'Bitte eine Beschreibung oder Fähigkeit eingeben.' };
    if (allRoles().some((x) => x.id !== d.id && norm(x.name) === norm(r.name))) return { error: 'Eine Rolle mit diesem Namen gibt es schon.' };
    if (d.id) {
      const i = customRoles.findIndex((x) => x.id === d.id);
      if (i < 0) return { error: 'Diese Rolle gibt es nicht mehr.' };
      r.id = d.id;
      customRoles[i] = r;
    } else {
      if (customRoles.length >= MAX_CUSTOM_ROLES) return { error: `Maximal ${MAX_CUSTOM_ROLES} eigene Rollen.` };
      customRoles.push(r);
    }
    const saved = saveCustomRoles();
    syncAllLobbies();
    return { ok: true, id: r.id, saved };
  });

  on('roleDelete', ({ id }) => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase === 'spiel') return { error: 'Rollen bearbeiten geht nur in der Lobby.' };
    const before = customRoles.length;
    customRoles = customRoles.filter((x) => x.id !== id);
    if (customRoles.length === before) return { error: 'Diese Rolle gibt es nicht mehr.' };
    for (const room of rooms.values()) delete room.settings.counts[id];
    saveCustomRoles();
    syncAllLobbies();
    return { ok: true };
  });

  // ---------- Spiel starten / beenden ----------
  on('startGame', () => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase === 'spiel') return { error: 'Das Spiel läuft schon.' };
    for (const p of c.room.players) if (p.status === 'waiting' && p.connected) p.status = 'active';
    const n = wouldPlay(c.room).length;
    if (n < MIN_PLAYERS) return { error: `Mindestens ${MIN_PLAYERS} Mitspieler nötig${c.room.settings.hostPlays ? '' : ' (ohne Spielleiter)'}.` };
    if (n > MAX_PLAYERS) return { error: `Höchstens ${MAX_PLAYERS} Mitspieler.` };
    const res = startGame(c.room);
    if (res.error) return res;
    sync(c.room);
    return { ok: true };
  });

  on('toLobby', () => {
    const c = adminCtx();
    if (c.error) return c;
    c.room.phase = 'lobby';
    c.room.game = null;
    for (const p of c.room.players) p.status = 'active';
    sync(c.room);
    return { ok: true };
  });

  // ---------- Nacht (Spielleiter trägt ein) ----------
  on('nightSet', (d) => {
    const c = gameCtx();
    if (c.error) return c;
    const g = c.g;
    if (g.zeit !== 'nacht') return { error: 'Es ist gerade nicht Nacht.' };
    const n = g.night;
    switch (d.what) {
      case 'victim': {
        if (d.id && !livingTarget(c, d.id)) return { error: 'Diese Person lebt nicht mehr.' };
        n.victim = d.id || null;
        if (!n.victim) n.heal = false;
        if (n.heal && n.victim) {
          // Heiltrank bezieht sich auf das neue Opfer – Selbstheilung prüfen
          const hexe = g.players.find((x) => x.role === 'hexe' && x.alive);
          if (hexe && hexe.id === n.victim && !c.room.settings.rules.witchSelfHeal) n.heal = false;
        }
        break;
      }
      case 'heal': {
        const want = !!d.on;
        if (want && !n.victim) return { error: 'Es gibt kein Opfer zum Heilen.' };
        if (want && !g.potions.heal && !n.heal) return { error: 'Der Heiltrank ist schon verbraucht.' };
        const hexe = g.players.find((x) => x.role === 'hexe' && x.alive);
        if (want && hexe && hexe.id === n.victim && !c.room.settings.rules.witchSelfHeal) return { error: 'Die Hexe darf sich nach euren Regeln nicht selbst heilen.' };
        if (want && !n.heal) g.potions.heal = false;
        if (!want && n.heal) g.potions.heal = true;
        n.heal = want;
        break;
      }
      case 'poison': {
        const id = d.id || null;
        if (id && !livingTarget(c, id)) return { error: 'Diese Person lebt nicht mehr.' };
        if (id && !n.poison && !g.potions.poison) return { error: 'Der Gifttrank ist schon verbraucht.' };
        if (id && !n.poison) g.potions.poison = false;
        if (!id && n.poison) g.potions.poison = true;
        n.poison = id;
        break;
      }
      case 'seer': {
        if (d.id && !gp(c.room, d.id)) return { error: 'Spieler nicht gefunden.' };
        n.seer = d.id || null;
        if (n.seer) log(c.room, `Der Seher hat sich ${nameOf(c.room, n.seer)} (${gp(c.room, n.seer).roleName}) angesehen.`, true);
        break;
      }
      case 'lovers': {
        if (g.nr !== 1 || !n.lovers) return { error: 'Amor wählt nur in der ersten Nacht.' };
        const ids = Array.isArray(d.ids) ? [...new Set(d.ids)].filter((id) => livingTarget(c, id)).slice(0, 2) : [];
        n.lovers = ids;
        if (ids.length === 2) {
          g.lovers = ids;
          log(c.room, `Amor hat ${ids.map((id) => nameOf(c.room, id)).join(' und ')} verliebt.`, true);
        } else g.lovers = null;
        break;
      }
      case 'target': {
        const r = findRole(String(d.role));
        if (!r) return { error: 'Unbekannte Rolle.' };
        if (d.id && !gp(c.room, d.id)) return { error: 'Spieler nicht gefunden.' };
        n.targets[r.id] = d.id ? { target: d.id, kills: !!d.kills } : null;
        break;
      }
      default:
        return { error: 'Unbekannte Aktion.' };
    }
    sync(c.room);
    return { ok: true };
  });

  on('step', ({ dir }) => {
    const c = gameCtx();
    if (c.error) return c;
    const g = c.g;
    if (g.zeit !== 'nacht') return { error: 'Es ist gerade nicht Nacht.' };
    g.step = Math.max(0, Math.min(g.steps.length - 1, g.step + (dir < 0 ? -1 : 1)));
    sync(c.room);
    return { ok: true };
  });

  on('morning', () => {
    const c = gameCtx();
    if (c.error) return c;
    if (c.g.zeit !== 'nacht') return { error: 'Es ist schon Tag.' };
    resolveNight(c.room);
    sync(c.room);
    return { ok: true };
  });

  // Fähigkeit beim Tod (Jäger o. ä.)
  on('pending', ({ id, kills }) => {
    const c = gameCtx();
    if (c.error) return c;
    const g = c.g;
    const job = g.pending[0];
    if (!job) return { error: 'Es gibt nichts zu erledigen.' };
    g.pending.shift();
    const r = findRole(job.role);
    if (id) {
      const t = livingTarget(c, id);
      if (!t) { g.pending.unshift(job); return { error: 'Diese Person lebt nicht mehr.' }; }
      if (job.role === 'jaeger') {
        log(c.room, `${nameOf(c.room, job.pid)} schießt als Jäger auf ${t.name}.`);
        g.deathsShown.push(...kill(c.room, id, 'jaeger'));
      } else if (kills) {
        log(c.room, `${nameOf(c.room, job.pid)} (${r ? r.name : ''}) nimmt ${t.name} mit.`);
        g.deathsShown.push(...kill(c.room, id, 'faehigkeit'));
      } else {
        log(c.room, `${nameOf(c.room, job.pid)} (${r ? r.name : ''}) wählt ${t.name}.`);
      }
    } else {
      log(c.room, `${nameOf(c.room, job.pid)} verzichtet auf die Fähigkeit${r ? ` (${r.name})` : ''}.`);
    }
    g.deathsShown = [...new Set(g.deathsShown)];
    finishIfWon(c.room);
    sync(c.room);
    return { ok: true };
  });

  // ---------- Tag ----------
  on('dayStart', () => {
    const c = gameCtx();
    if (c.error) return c;
    if (c.g.zeit !== 'tag' || c.g.pending.length) return { error: 'Gerade nicht möglich.' };
    c.g.morning = false;
    log(c.room, 'Diskussion und Abstimmung beginnen.');
    sync(c.room);
    return { ok: true };
  });

  on('dayVote', ({ id }) => {
    const c = gameCtx();
    if (c.error) return c;
    const g = c.g;
    if (g.zeit !== 'tag' || g.morning || g.pending.length) return { error: 'Gerade wird nicht abgestimmt.' };
    if (g.dayVoteDone) return { error: 'Heute wurde schon abgestimmt.' };
    g.dayVoteDone = true;
    g.deathsShown = [];
    if (id) {
      if (!livingTarget(c, id)) { g.dayVoteDone = false; return { error: 'Diese Person lebt nicht mehr.' }; }
      g.deathsShown = kill(c.room, id, 'abstimmung');
    } else {
      log(c.room, 'Das Dorf hat sich auf niemanden geeinigt.');
    }
    finishIfWon(c.room);
    sync(c.room);
    return { ok: true };
  });

  on('night', () => {
    const c = gameCtx();
    if (c.error) return c;
    const g = c.g;
    if (g.zeit !== 'tag' || g.pending.length) return { error: 'Gerade nicht möglich.' };
    g.nr += 1;
    beginNight(c.room);
    sync(c.room);
    return { ok: true };
  });

  // Korrektur durch den Spielleiter
  on('setAlive', ({ id, alive: on }) => {
    const c = gameCtx();
    if (c.error) return c;
    const x = gp(c.room, id);
    if (!x) return { error: 'Spieler nicht gefunden.' };
    if (on) {
      if (x.alive) return { ok: true };
      x.alive = true; x.cause = null; x.diedAt = null;
      log(c.room, `Korrektur: ${x.name} lebt wieder.`);
    } else {
      if (!x.alive) return { ok: true };
      kill(c.room, id, 'spielleiter');
    }
    finishIfWon(c.room);
    sync(c.room);
    return { ok: true };
  });

  on('endGame', () => {
    const c = gameCtx();
    if (c.error) return c;
    c.g.winner = { side: 'abbruch', text: 'Der Spielleiter hat das Spiel beendet.' };
    c.room.phase = 'ende';
    log(c.room, 'Spiel vom Spielleiter beendet.');
    sync(c.room);
    return { ok: true };
  });

  socket.on('disconnect', () => detach(socket));
});

// ------------------------------------------------------------------
// Aufräumen
// ------------------------------------------------------------------
setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    if (now - room.lastActive > ROOM_IDLE_MS) { deleteRoom(room, 'Der Raum wurde wegen Inaktivität geschlossen.'); continue; }
    if (room.emptySince && now - room.emptySince > ROOM_EMPTY_MS) { deleteRoom(room, 'Der Raum wurde geschlossen.'); continue; }
    const admin = findPlayer(room, room.adminId);
    if (!admin || (!admin.connected && admin.disconnectedAt && now - admin.disconnectedAt > ADMIN_GRACE_MS)) {
      if (pickNewAdmin(room)) sync(room);
    }
  }
  for (const [ip, f] of pinFails) if (f.until && f.until < now) pinFails.delete(ip);
}, 5000).unref();

server.listen(PORT, () => {
  console.log(`Radlers Werwolf läuft auf Port ${PORT}`);
  if (!HOST_PIN) console.warn('ACHTUNG: HOST_PIN ist nicht gesetzt – niemand kann Spiele erstellen.');
});
