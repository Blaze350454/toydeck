// ToyDeck — control several Bluetooth toys at once (JoyHub-protocol toys).
//
// Protocol (from analysing the official app):
//   Service 0xFFA0; send every command to EVERY write-without-response characteristic in it.
//   Intensity:  A0 03 <slot1> <slot2> <slot3> <slot4> AA   (each 0-255; toys ignore shorter commands)
//   Stop all:   A0 03 00 00 00 00 AA
//   Extras:     A0 <fn> 01 00 01 FF = on, A0 <fn> 00 00 00 00 = off
//               fn: 04 heat, 14 lights, 07 suction, 0D squeeze, 25 wiggle, 24 squirt

const SERVICE = 0xffa0;
const TICK_MS = 100;            // how often patterns update
const KEEPALIVE_MS = 1000;      // resend the current level this often even if unchanged
const MIN_SLOTS = 4;            // toys expect at least 4 motor slots
const REC_STEP_MS = 100;        // recording resolution
const REC_MAX_MS = 30 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 10000;
const STOP_BYTES = new Uint8Array([0xa0, 0x03, 0, 0, 0, 0, 0xaa]);
// Heat is on/off only. Suction takes a level: A0 07 01 00 <level> FF (level count depends on the toy).
const HEAT_ON = 'a004010001ff';
const HEAT_OFF = 'a00400000000';
const SUCK_OFF = 'a00700000000';
const suckCmd = (level) => (level > 0 ? `a0070100${level.toString(16).padStart(2, '0')}ff` : SUCK_OFF);
const BATTERY_POLL_MS = 60000;
// On/off extras. "Ripple" is JoyHub's separate wiggle/ripple command (A0 25), not a motor: a motor that
// wiggles is set up as motor Type "Wiggle" instead.
const EXTRAS = {
  light:   { label: 'Lights',  on: 'a014010001ff', off: 'a01400000000' },
  squeeze: { label: 'Squeeze', on: 'a00d000001ff', off: 'a00d00000000' },
  ripple:  { label: 'Ripple',  on: 'a025010001ff', off: 'a02500000000' },
  squirt:  { label: 'Squirt',  on: 'a024010001ff', off: 'a02400000000' },
};

// ---------- small helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const hexToBytes = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => { throw new Error('timed out'); })]);
const fmtTime = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { return false; }
    onStoreSet?.(key);   // device sync watches its keys
    return true;
  },
};
let onStoreSet = null;
const statusEl = $('#status');
let statusTimer;
// ---------- troubleshooting log ----------
// Off by default. On: what happens on this device (taps and settings, every start and stop of a toy with the code
// that caused it, device sync, errors) is kept here, and with Sync devices on it is also written to the private sync
// repo as debug/<device>.json every few seconds, so a problem can be watched while it happens. Never holds the token.
const TLOG_MAX = 1500;
const tl = { on: store.get('toydeck.tlogOn', false), items: store.get('toydeck.tlog', []), timer: 0, upTimer: 0, sha: null, dirty: false };
const tlDevice = (() => {
  let id = store.get('toydeck.devId', null);
  if (!id) { id = Math.random().toString(36).slice(2, 6); store.set('toydeck.devId', id); }
  const kind = /Android|iPhone|iPad/.test(navigator.userAgent) ? 'phone' : (navigator.userAgentData?.platform || 'computer');
  return `${kind}-${id}`.replace(/[^\w-]/g, '');
})();
function tlog(kind, msg) {
  if (!tl.on) return;
  const d = new Date();
  const t = `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  tl.items.push(`${t} [${kind}] ${msg}`);
  if (tl.items.length > TLOG_MAX) tl.items.splice(0, tl.items.length - TLOG_MAX);
  tl.dirty = true;
  clearTimeout(tl.timer);
  tl.timer = setTimeout(() => { store.set('toydeck.tlog', tl.items); renderTlog(); }, 300);
  if (!tl.upTimer) tl.upTimer = setTimeout(uploadTlog, 6000);   // at most one upload per 6 s
}
// "stopToy @725 < applySavedSettings @3020": who set it, from the call stack (line numbers in app.js)
function callers() {
  return (new Error().stack || '').split('\n').slice(3, 9)
    .map((l) => l.trim().replace(/^at /, '').replace(/\s*\(?[a-z]+:\/\/[^\s)]*?\/app\.js:(\d+):\d+\)?/, ' @$1').replace(/[a-z]+:\/\/\S+/, '?'))
    .join(' < ');
}
function watchRunning(toy) {
  let running = !!toy.running;
  Object.defineProperty(toy, 'running', {
    enumerable: true,
    get: () => running,
    set(v) {
      v = !!v;
      if (v !== running) tlog('run', `${toy.name}: ${v ? 'started' : 'STOPPED'} by ${callers()}`);
      running = v;
    },
  });
  return toy;
}
async function uploadTlog() {
  tl.upTimer = 0;
  if (!tl.on || !tl.dirty || !sync.cfg) return;
  tl.dirty = false;
  const file = `debug/${tlDevice}.json`;
  try {
    const version = (await caches.keys().catch(() => [])).find((k) => k.startsWith('toydeck-')) ?? '?';
    if (!tl.sha) {
      const r = await ghFetch(`/contents/${file}`);
      if (r.ok) tl.sha = (await r.json()).sha;
    }
    const body = { device: tlDevice, version, ua: navigator.userAgent, saved: new Date().toISOString(), log: tl.items.slice(-600) };
    const r = await ghFetch(`/contents/${file}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: `ToyDeck troubleshooting log from ${tlDevice}`, content: b64encode(JSON.stringify(body, null, 1)), ...(tl.sha ? { sha: tl.sha } : {}) }),
    });
    if (r.ok) tl.sha = (await r.json()).content.sha;
    else { tl.sha = null; tl.dirty = true; }   // someone else's copy or a stale sha: fetch it again next time
  } catch { tl.dirty = true; }
  if (tl.dirty && !tl.upTimer) tl.upTimer = setTimeout(uploadTlog, 15000);
}
function renderTlog() {
  const view = document.getElementById('tlog-view');
  if (view && !view.closest('details')?.open) return;
  if (view) { view.textContent = tl.items.slice(-40).join('\n'); view.scrollTop = view.scrollHeight; }
}

function say(msg, sticky = false) {
  tlog('msg', msg);
  statusEl.textContent = msg;
  clearTimeout(statusTimer);
  if (!sticky) statusTimer = setTimeout(() => { statusEl.textContent = ''; }, 6000);
}
// Two-tap confirm for destructive buttons (no browser dialogs).
function confirmTap(btn, label, action) {
  if (btn.dataset.armed) {
    delete btn.dataset.armed;
    btn.classList.remove('danger-confirm');
    action();
    return;
  }
  const original = btn.textContent;
  btn.dataset.armed = '1';
  btn.textContent = label;
  btn.classList.add('danger-confirm');
  setTimeout(() => {
    if (!btn.dataset.armed) return;
    delete btn.dataset.armed;
    btn.textContent = original;
    btn.classList.remove('danger-confirm');
  }, 3000);
}

// ---------- patterns ----------
// Shared pattern: { id, name, stepMs, steps: [0..1, ...], builtin? }
// Recorded pattern (one toy only): { id, name, stepMs, tracks: [[motor1...], [motor2...]], toyKey, recorded: true }
function gen(n, f) { return Array.from({ length: n }, (_, i) => +clamp(f(i, n), 0, 1).toFixed(3)); }
function seeded(seed) { return () => ((seed = (seed * 16807) % 2147483647) / 2147483647); }
const rnd = seeded(42);
const BUILTIN = [
  { id: 'steady', name: 'Steady', stepMs: 100, steps: [1] },
  { id: 'pulse', name: 'Pulse', stepMs: 100, steps: [1, 1, 1, 1, 1, 0, 0, 0, 0, 0] },
  { id: 'wave', name: 'Wave', stepMs: 100, steps: gen(30, (i, n) => 0.55 - 0.45 * Math.cos((2 * Math.PI * i) / n)) },
  { id: 'climb', name: 'Climb', stepMs: 100, steps: gen(50, (i, n) => 0.1 + (0.9 * i) / (n - 1)) },
  { id: 'heartbeat', name: 'Heartbeat', stepMs: 100, steps: [1, 0.3, 0.9, 0.2, 0, 0, 0, 0, 0, 0] },
  { id: 'stairs', name: 'Stairs', stepMs: 100, steps: gen(32, (i) => 0.25 * (Math.floor(i / 8) + 1)) },
  { id: 'tease', name: 'Tease', stepMs: 100, steps: gen(60, (i) => (i < 45 ? 0.15 + 0.6 * (i / 45) : i < 50 ? 1 : 0.05)) },
  { id: 'flutter', name: 'Flutter', stepMs: 50, steps: [0.9, 0.4, 0.9, 0.4, 0.9, 0.4, 0.7, 0.2] },
  { id: 'surge', name: 'Surge', stepMs: 100, steps: gen(40, (i, n) => Math.pow(Math.sin((Math.PI * i) / n), 3)) },
  { id: 'random', name: 'Random', stepMs: 150, steps: gen(64, () => 0.2 + 0.8 * rnd()) },
  // Shuffle: plays a random built-in pattern for 30 s, then another (never the same one twice in a row).
  { id: 'shuffle', name: 'Shuffle', shuffle: true, stepMs: 100, steps: [0] },
].map((p) => ({ ...p, builtin: true }));
const SHUFFLE_MS = 30000;
let customPatterns = store.get('toydeck.patterns', []);
let recordings = store.get('toydeck.recordings', []);

const sharedPatterns = () => [...BUILTIN, ...customPatterns];
const patternsFor = (toy) => [...sharedPatterns(), ...recordings.filter((r) => r.toyKey === toy.key)];
const findPattern = (id) => [...sharedPatterns(), ...recordings].find((p) => p.id === id) ?? BUILTIN[0];
const patternLength = (p) => (p.tracks ? p.tracks[0].length : p.steps.length);
const patternValue = (p, motor, i) => {
  const track = p.tracks ? p.tracks[motor % p.tracks.length] : p.steps;
  return track[i % track.length];
};
// Shuffle state lives on whoever plays it: owner.shuf[key] = { id, ms } (a toy card, or a group's sections together).
function pickShuffle(not = null) {
  const pool = BUILTIN.filter((p) => !p.shuffle && p.id !== '__try' && p.id !== not);
  return pool[Math.floor(Math.random() * pool.length)].id;
}
function shuffleState(owner, key) {
  owner.shuf ??= {};
  return (owner.shuf[key] ??= { id: pickShuffle(), ms: 0 });
}
// The pattern actually playing: Shuffle's current pick, or the pattern itself.
function playing(owner, key, id) {
  const p = findPattern(id);
  return p.shuffle ? findPattern(shuffleState(owner, key).id) : p;
}
// Counts Shuffle's 30 s. True when it just moved on to another pattern (start it from the top).
// Toys started by "Play on all" share one state, so call this once per state per tick.
function stepShuffle(s, dt) {
  s.ms += dt;
  if (s.ms < SHUFFLE_MS) return false;
  s.ms = 0;
  s.id = pickShuffle(s.id);
  return true;
}
const shuffleText = (owner, key) => {
  const s = shuffleState(owner, key);
  return `Now: ${findPattern(s.id).name} · next in ${fmtTime(SHUFFLE_MS - s.ms + 999)}`;
};
// Rename keeps the id, so toys playing it, sync and the pattern lists all follow. Returns false if it isn't yours.
function renamePattern(id, name) {
  const i = customPatterns.findIndex((p) => p.id === id);
  if (i >= 0) { customPatterns[i] = { ...customPatterns[i], name }; savePatterns(); return true; }
  const r = recordings.findIndex((p) => p.id === id);
  if (r >= 0) { recordings[r] = { ...recordings[r], name }; saveRecordings(); return true; }
  return false;
}
function savePatterns() { store.set('toydeck.patterns', customPatterns); refreshPatternSelects(); }
function saveRecordings() {
  const ok = store.set('toydeck.recordings', recordings);
  refreshPatternSelects();
  return ok;
}

// ---------- toys: state + persistence ----------
const toys = new Map();   // key -> toy (saved toys too, even when not connected)
let masterLevel = 1;
const toySettings = store.get('toydeck.toys', {});
// What each motor does. The All toys panel can switch one kind on/off across every toy.
// "Suction" here is a motor channel (A0 03): JoyHub drives a toy's suction that way when the toy's suction has
// no level steps (e.g. J-Rosella 2). Toys whose suction takes levels use "Suction levels" (A0 07) instead.
// "Flipper" = a motor that flips/flicks (tapping tongue or flap): an ordinary motor channel, named for what it does.
const MOTOR_TYPES = { vibe: 'Vibe', thrust: 'Thrust', wiggle: 'Wiggle', flip: 'Flipper', suction: 'Suction' };
// Panel rows for motors are per numbered motor: "vibe1" = every toy's 1st vibe motor, "vibe2" its 2nd, ...
const MOTOR_FN = /^(vibe|thrust|wiggle|flip|suction)([1-4])$/;
const isMotorFn = (fn) => MOTOR_FN.test(fn);
const groupLevels = {};   // panel level per row ("vibe1", "thrust1"...)
const groupLevel = (fn) => groupLevels[fn] ?? 0.5;
// Override on: the panel's levels drive every motor on every toy. Off (the default): each toy uses its own sliders.
// New key 'toydeck.overrideOn' (was 'toydeck.override', default on) so every device starts Off once after the change.
let overrideOn = store.get('toydeck.overrideOn', false) === true;
// Panel off: the All toys panel has no effect on any toy (no override, no master level, no group switches).
let panelOn = store.get('toydeck.panelOn', true) !== false;
// Run in background (this device only): toys keep going while ToyDeck is hidden. Off = old behaviour,
// phones stop the toys when you switch apps.
let bgRun = store.get('toydeck.bgRun', true) !== false;
// Phone media notification that keeps ToyDeck alive in the background (see "phone behaviour").
const keeper = { audio: null, blocked: false, wantPaused: false };
// Groups: toys tied together. Each kind of motor (Vibe, Thrust, Wiggle...) has one section that drives that kind
// on every toy in the group, by its own level or pattern. Saved and synced:
//   { id, name, members: [toyKey], sections: { vibe: { on, mode: 'manual'|'pattern', level, patternId, strength, speed } } }
// A toy is in one group at a time. Running, pattern position and the card are this device only (tgRun).
let toyGroups = store.get('toydeck.groups', []);
const tgRun = new Map();   // group id -> { running, phase: { vibe: 0 }, collapsed, ui, sig }
const panelOverrides = () => panelOn && overrideOn;
let groupSig = '';                                // which function rows the panel currently shows

// Name shown in the app. Every JoyHub toy's Bluetooth name starts with "J-" (J-Phantom, J-Pinhead...),
// so it's left off on screen. toy.name keeps the real name: reconnecting and pictures match on it.
function shownName(toy) {
  const name = String(toy.name ?? '').replace(/^J[-_ ]+(?=\S)/i, '') || toy.name;
  // Two saved toys with one Bluetooth name (two of a model, or one toy saved twice): number the second one.
  const same = [...toys.values()].filter((t) => t.name === toy.name).map((t) => t.key).sort();
  const i = same.indexOf(toy.key);
  return i > 0 ? `${name} ${i + 1}` : name;
}
function fitSlots(slots, n) {
  const out = (slots ?? []).slice(0, n);
  for (let s = 1; out.length < n; s++) if (!out.includes(s)) out.push(s);
  return out;
}
// Minimum power per motor (0-200 raw). Older saves (and older app versions) have one number for the whole toy.
const readMinPowers = (s) => Array.from({ length: 4 }, (_, i) => clamp(Math.round(
  (Array.isArray(s?.minPowers) ? s.minPowers[i] : s?.minPower) ?? 0) || 0, 0, 200));
// Slider limits per motor, in % ([low, high]): the motor's slider can't be moved outside them (the [ ] brackets).
const readLimits = (s) => Array.from({ length: 4 }, (_, i) => {
  const l = s?.limits?.[i];
  const lo = clamp(Math.round(+l?.[0] || 0), 0, 99);
  const hi = clamp(Math.round(l?.[1] == null ? 100 : +l[1] || 0), lo + 1, 100);
  return [lo, hi];
});
const readLimitLocks = (s) => Array.from({ length: 4 }, (_, i) => s?.limitLocks?.[i] === true);   // 🔒: brackets can't move
const readMinLocks = (s) => Array.from({ length: 4 }, (_, i) => s?.minLocks?.[i] === true);       // 🔒: minimum power can't move
const readPatMotors = (s) => Array.from({ length: 4 }, (_, i) => s?.patMotors?.[i] !== false);    // motors a pattern drives (default all)
const limitLevel = (toy, m, v) => clamp(v, toy.limits[m][0] / 100, toy.limits[m][1] / 100);
function saveToySettings(toy) {
  // A copy, not the live arrays: a slider still being dragged must not leak into the saved (and synced) settings.
  toySettings[toy.key] = structuredClone({
    motors: toy.motors, slots: toy.slots, minPowers: toy.minPowers, minPower: toy.minPowers[0], limits: toy.limits, limitLocks: toy.limitLocks, minLocks: toy.minLocks, patMotors: toy.patMotors, linked: toy.linked, levels: toy.levels, name: toy.name,
    hasHeat: toy.hasHeat, hasSuck: toy.hasSuck, suckLevels: toy.suckLevels, motorTypes: toy.motorTypes,
    extras: Object.keys(EXTRAS).filter((k) => toy.hasExtra[k]),
  });
  store.set('toydeck.toys', toySettings);
  renderGroups();
}

function makeToy(key, saved = {}) {
  const motors = saved.motors ?? 1;
  return watchRunning({
    key,
    device: null,
    name: saved.name || 'Toy',
    motors,
    slots: fitSlots(saved.slots, motors),
    motorTypes: Array.from({ length: 4 }, (_, i) => (saved.motorTypes?.[i] in MOTOR_TYPES ? saved.motorTypes[i] : 'vibe')),
    minPowers: readMinPowers(saved),   // per motor
    limits: readLimits(saved),         // per motor slider [low, high] %
    limitLocks: readLimitLocks(saved), // per motor: limits locked
    minLocks: readMinLocks(saved),     // per motor: minimum power locked
    patMotors: readPatMotors(saved),   // per motor: does Pattern mode drive it
    // Slider positions are remembered; motors always start Off so nothing runs on connect.
    levels: Array.from({ length: 4 }, (_, i) => saved.levels?.[i] ?? 0),
    enabled: [true, true, true, true],   // per-motor On/Off; the card's Start/Stop is the main switch
    running: false,                      // always starts stopped: press Start
    strengthOn: true,
    speedOn: true,
    linked: saved.linked ?? true,
    mode: 'manual',
    patternId: 'wave',
    pStrength: 1,   // 100%: a pattern's top step = full power
    pSpeed: 1,
    offset: false,
    phase: 0,
    hasHeat: saved.hasHeat ?? false,
    hasSuck: saved.hasSuck ?? false,
    hasExtra: Object.fromEntries(Object.keys(EXTRAS).map((k) => [k, (saved.extras ?? []).includes(k)])),
    extraOn: Object.fromEntries(Object.keys(EXTRAS).map((k) => [k, false])),   // extras always start off
    suckLevels: saved.suckLevels ?? 5,
    heat: false,      // heat/suction always start off
    suck: 0,
    battery: null,    // % if the toy has the standard battery service
    batteryTimer: null,
    connected: false,
    connecting: false,
    writeChars: [],
    queue: [],        // one-off commands (stop, heat, suction...) sent in order
    charInfo: '',
    writing: false,
    pending: null,
    lastHex: '',
    lastSentAt: 0,
    lastRx: '',
    lastError: '',
    manualStop: false,
    rec: null,        // active recording
    recDraft: null,   // finished recording waiting for a name
    collapsed: false, // card shows only picture + name; saved toys start this way
  });
}

const watchedDevices = new WeakSet();
function attachDevice(toy, device) {
  toy.device = device;
  if (device.name) toy.name = device.name;
  if (!watchedDevices.has(device)) {
    watchedDevices.add(device);
    device.addEventListener('gattserverdisconnected', () => onDisconnected(toy));
  }
  renderToyName(toy);
}

// Find the saved toy a picked device belongs to: same id first, then same name.
function toyForDevice(device) {
  if (toys.has(device.id)) return toys.get(device.id);
  return [...toys.values()].find((t) => !t.connected && t.name === device.name && (!t.device || t.device.id === device.id));
}

// ---------- Bluetooth ----------
async function addToy() {
  let device;
  try {
    device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: [SERVICE, 'battery_service'] });
  } catch (err) {
    if (err.name !== 'NotFoundError') say(`Couldn't open the Bluetooth picker: ${err.message}`);
    return; // NotFoundError = user closed the picker
  }
  let toy = toyForDevice(device);
  if (toy?.connected) { say(`${shownName(toy)} is already connected.`); return; }
  if (!toy) {
    toy = makeToy(device.id, toySettings[device.id] ?? { name: device.name });
    toys.set(toy.key, toy);
    buildToyCard(toy);
    for (const t of toys.values()) renderToyName(t);   // a second toy of the same name: "… 2" (see shownName)
  }
  attachDevice(toy, device);
  saveToySettings(toy);
  await connectToy(toy);
}

// "Connect" on a saved toy: reuse the remembered device if Chrome gave it back,
// otherwise open the picker filtered to just this toy's name (one tap).
async function connectSaved(toy) {
  toy.manualStop = false;
  if (toy.device) {
    const ok = await connectToy(toy, { quiet: true });
    if (ok) return;
  }
  let device;
  try {
    device = await navigator.bluetooth.requestDevice({ filters: [{ name: toy.name }], optionalServices: [SERVICE, 'battery_service'] });
  } catch (err) {
    if (err.name === 'NotFoundError') say(`${shownName(toy)} wasn't picked. Make sure it's switched on and nearby.`);
    else say(`Couldn't open the Bluetooth picker: ${err.message}`);
    return;
  }
  attachDevice(toy, device);
  await connectToy(toy);
}

async function connectToy(toy, { quiet = false } = {}) {
  if (toy.connecting || !toy.device) return false;
  toy.connecting = true;
  setBadge(toy, 'Connecting…', '');
  try {
    const server = await withTimeout(toy.device.gatt.connect(), CONNECT_TIMEOUT_MS);
    const service = await server.getPrimaryService(SERVICE);
    const chars = await service.getCharacteristics();
    toy.writeChars = chars.filter((c) => c.properties.writeWithoutResponse);
    if (!toy.writeChars.length) toy.writeChars = chars.filter((c) => c.properties.write);
    if (!toy.writeChars.length) throw new Error('no writable characteristic in service FFA0');
    toy.charInfo = chars.map((c) => {
      const p = c.properties;
      const flags = [p.read && 'R', p.write && 'W', p.writeWithoutResponse && 'Wnr', p.notify && 'N', p.indicate && 'I'].filter(Boolean).join('/');
      return `${c.uuid.slice(4, 8)}(${flags})`;
    }).join(' ');
    const notify = chars.find((c) => c.properties.notify);
    if (notify) {
      try {
        await notify.startNotifications();
        notify.addEventListener('characteristicvaluechanged', (e) => {
          toy.lastRx = toHex(new Uint8Array(e.target.value.buffer));
          updateDebug(toy);
        });
      } catch { /* notifications are optional */ }
    }
    toy.connected = true;
    toy.manualStop = false;
    toy.lastHex = '';
    toy.queue = [];
    toy.heat = false;
    for (const k of Object.keys(EXTRAS)) toy.extraOn[k] = false;
    toy.suck = 0;
    if (toy.ui) renderFeatures(toy);
    readBattery(toy, server);
    say(`${shownName(toy)} connected.`);
    return true;
  } catch (err) {
    toy.connected = false;
    try { toy.device.gatt.disconnect(); } catch { /* not connected */ }
    if (!quiet) {
      if (err.name === 'NotFoundError' || /FFA0|service/i.test(err.message)) {
        say(`${shownName(toy)} doesn't look like a supported toy (no FFA0 service).`, true);
      } else {
        say(`Couldn't connect to ${shownName(toy)}: ${err.message}. Is it on and nearby?`, true);
      }
    }
    return false;
  } finally {
    toy.connecting = false;
    refreshToyState(toy);
  }
}

// Standard Bluetooth battery service (0x180F), if the toy has it. The official app never reads battery.
async function readBattery(toy, server) {
  clearInterval(toy.batteryTimer);
  toy.battery = null;
  toy.batteryNote = '';
  try {
    const service = await server.getPrimaryService('battery_service');
    const level = await service.getCharacteristic('battery_level');
    const read = async () => {
      try { toy.battery = (await level.readValue()).getUint8(0); updateBattery(toy); } catch { /* toy busy */ }
    };
    await read();
    try {
      await level.startNotifications();
      level.addEventListener('characteristicvaluechanged', (e) => { toy.battery = e.target.value.getUint8(0); updateBattery(toy); });
    } catch {
      toy.batteryTimer = setInterval(() => { if (toy.connected) read(); }, BATTERY_POLL_MS);
    }
  } catch (err) {
    // SecurityError = permission from before battery support; reconnecting through the picker fixes it.
    toy.batteryNote = err.name === 'SecurityError' ? 'battery: tap Disconnect, then Connect, to allow it' : 'battery: not reported by this toy';
  }
  updateBattery(toy);
  updateDebug(toy);
}

async function onDisconnected(toy) {
  tlog('ble', `${toy.name}: Bluetooth disconnected (running: ${toy.running})`);
  toy.connected = false;
  toy.writing = false;
  toy.pending = null;
  toy.queue = [];
  clearInterval(toy.batteryTimer);
  toy.battery = null;
  updateBattery(toy);
  if (toy.rec) finishRecording(toy);
  if (!toys.has(toy.key)) return;
  refreshToyState(toy);
  if (toy.manualStop || toy.reconnecting) return;   // one reconnect loop per toy: a failed try can fire this again
  toy.reconnecting = true;
  try {
  // try to get it back a few times (toys drop out when they go out of range)
  for (let i = 0; i < 3 && toys.has(toy.key) && !toy.connected && !toy.manualStop; i++) {
    await sleep(1500 * (i + 1));
    if (toys.has(toy.key) && !toy.connected && !toy.manualStop) await connectToy(toy, { quiet: i < 2 });
  }
  // Still running (on its own or in a group)? Keep trying quietly for a few minutes: on a PC with several toys
  // one often drops for a moment and is back half a minute later (seen in the troubleshooting log 2026-12-27).
  const lost = () => toys.has(toy.key) && !toy.connected && !toy.manualStop && toyRunning(toy);
  for (let i = 0; i < 12 && lost(); i++) {
    await sleep(15000);
    if (!lost()) break;
    tlog('ble', `${toy.name}: trying to reconnect (${i + 1} of 12)`);
    if (await connectToy(toy, { quiet: true })) break;   // it says "… connected." itself
  }
  } finally {
    toy.reconnecting = false;
  }
}

// Reconnect toys Chrome still has permission for, without any taps (where Chrome supports it).
async function autoReconnect() {
  if (typeof navigator.bluetooth?.getDevices !== 'function') return;
  let devices = [];
  try { devices = await navigator.bluetooth.getDevices(); } catch { return; }
  for (const device of devices) {
    const toy = toyForDevice(device);
    if (!toy) continue;
    attachDevice(toy, device);
    refreshToyState(toy);
    connectToy(toy, { quiet: true }).then((ok) => {
      if (ok || typeof device.watchAdvertisements !== 'function') return;
      // Not in range yet: connect as soon as the toy is switched on.
      const onAdvert = () => {
        device.removeEventListener('advertisementreceived', onAdvert);
        if (!toy.connected) connectToy(toy, { quiet: true });
      };
      device.addEventListener('advertisementreceived', onAdvert);
      device.watchAdvertisements().catch(() => {});
    });
  }
}

// One write in flight per toy. Every write characteristic gets every command.
// Motor levels: only the newest matters (pending). One-off commands (queued) are all sent, in order, first.
function send(toy, bytes, queued = false) {
  if (!toy.connected || !toy.writeChars.length) return;
  if (queued) toy.queue.push(bytes); else toy.pending = bytes;
  pump(toy);
}
function pump(toy) {
  if (toy.writing || !toy.connected) return;
  let bytes;
  if (toy.queue.length) bytes = toy.queue.shift();
  else if (toy.pending) { bytes = toy.pending; toy.pending = null; }
  else return;
  toy.writing = true;
  (async () => {
    for (const c of toy.writeChars) {
      try {
        if (c.properties.writeWithoutResponse) await c.writeValueWithoutResponse(bytes);
        else await c.writeValue(bytes);
        toy.lastError = '';
      } catch (err) {
        const e = `${c.uuid.slice(4, 8)}: ${err.message}`;
        if (e !== toy.lastError) tlog('ble', `${toy.name}: write failed: ${e}`);
        toy.lastError = e;
      }
    }
  })().finally(() => {
    toy.writing = false;
    pump(toy);
  });
}

function motorByte(toy, level, m) {
  if (level <= 0.001) return 0;
  const min = toy.minPowers[m] ?? 0;
  return Math.round(clamp(min + (255 - min) * level, 1, 255));
}

// Levels from the sliders, before the master level (what recordings capture).
// A motor that's switched Off sends 0 but keeps its slider position.
// Nothing runs until the card's Start button is pressed (toy.running).
function manualLevels(toy) {
  return Array.from({ length: toy.motors }, (_, m) => {
    const i = toy.linked ? 0 : m;
    return toy.running && toy.enabled[i] ? effectiveLevel(toy, m) : 0;
  });
}
// A motor's level: the All toys panel's level for its type when that type is on Override, else its own slider.
function effectiveLevel(toy, m) {
  if (panelOverrides()) return groupLevel(slotKey(toy, m));
  const i = toy.linked ? 0 : m;
  return limitLevel(toy, i, toy.levels[i]);   // a level saved before its limits were set still obeys them
}
function overridden() { return panelOverrides(); }

// Motors a pattern drives (Pattern mode's motor buttons). Indexes, 0-based.
function patternMotors(toy) {
  return Array.from({ length: toy.motors }, (_, m) => m).filter((m) => toy.patMotors[m]);
}

function currentLevels(toy) {
  let out;
  const g = groupOf(toy);
  if (liveTargets(toy)) {
    out = liveLevels(toy);   // recording a pattern in the editor: these toys follow its Level slider
  } else if (g) {
    out = groupMotorLevels(toy, g);   // in a group: its sections drive every motor
  } else if (toy.mode === 'pattern') {
    const p = playing(toy, 'card', toy.patternId);
    const len = patternLength(p);
    const n = toy.motors;
    const strength = toy.running && toy.strengthOn ? toy.pStrength : 0;
    const on = patternMotors(toy);   // the motors ticked under "Motors"; the rest stay still
    out = Array.from({ length: n }, (_, m) => {
      const k = on.indexOf(m);
      if (k < 0) return 0;
      const shift = toy.offset && on.length > 1 && !p.tracks ? Math.floor((len * k) / on.length) : 0;
      return patternValue(p, m, Math.floor(toy.phase) + shift) * strength;
    });
  } else {
    out = manualLevels(toy);
  }
  return out.map((v) => clamp(v * (panelOn ? masterLevel : 1), 0, 1));
}

function buildCommand(toy) {
  const values = Array(Math.max(MIN_SLOTS, ...toy.slots)).fill(0);
  currentLevels(toy).forEach((l, m) => {
    const i = toy.slots[m] - 1;
    values[i] = Math.max(values[i], motorByte(toy, l, m));
  });
  return new Uint8Array([0xa0, 0x03, ...values, 0xaa]);
}

// ---------- main loop ----------
let lastTick = performance.now();
function tick() {
  const now = performance.now();
  const dt = now - lastTick;
  lastTick = now;
  advanceGroups(dt);
  if (live.rec) capturePatternRec(now);
  const shuffled = new Map();   // Shuffle state -> moved on this tick
  for (const toy of toys.values()) {
    // Speed Off freezes the pattern on its current step (and Shuffle's clock).
    if (toy.mode === 'pattern' && toy.running && toy.speedOn) {
      if (findPattern(toy.patternId).shuffle) {
        const s = shuffleState(toy, 'card');
        if (!shuffled.has(s)) shuffled.set(s, stepShuffle(s, dt));
        if (shuffled.get(s)) toy.phase = 0;
      }
      const p = playing(toy, 'card', toy.patternId);
      toy.phase = (toy.phase + (dt * toy.pSpeed) / p.stepMs) % patternLength(p);
    }
    if (toy.rec) captureRecording(toy, now);
    if (!toy.connected || toy.motors === 0) continue;   // 0 motors (e.g. suction only): no motor commands
    const bytes = buildCommand(toy);
    const hex = toHex(bytes);
    if (hex !== toy.lastHex || now - toy.lastSentAt > KEEPALIVE_MS) {
      toy.lastHex = hex;
      toy.lastSentAt = now;
      send(toy, bytes);
      updateDebug(toy);
    }
  }
}
// The loop runs on a worker's timer. A hidden or minimized page slows its own timers to once a second
// (and later once a minute), which stalls patterns; a worker's timer keeps its pace in the background.
(function startTicking() {
  try {
    const src = `setInterval(() => postMessage(0), ${TICK_MS});`;
    const worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    worker.onmessage = () => tick();
    return;
  } catch { /* no workers: fall back to the page's own timer */ }
  setInterval(tick, TICK_MS);
})();

// ---------- recording (per toy) ----------
function startRecording(toy) {
  if (toy.mode !== 'manual') { toy.mode = 'manual'; syncToyUI(toy); }
  setRunning(toy, true);   // recording what you feel, so the toy runs while recording
  const now = performance.now();
  toy.recDraft = null;
  toy.rec = { start: now, last: now, tracks: Array.from({ length: toy.motors }, () => []) };
  captureRecording(toy, now, true);
  refreshRecUI(toy);
  say(`Recording ${shownName(toy)}. Move the sliders, then press Stop.`);
}
function captureRecording(toy, now, first = false) {
  const rec = toy.rec;
  const steps = first ? 1 : Math.floor((now - rec.last) / REC_STEP_MS);
  if (steps <= 0) return;
  if (!first) rec.last += steps * REC_STEP_MS;
  const levels = manualLevels(toy);
  for (let s = 0; s < steps; s++) rec.tracks.forEach((t, m) => t.push(+levels[m].toFixed(2)));
  toy.ui.recTime.textContent = `${fmtTime(now - rec.start)} recorded`;
  if (now - rec.start >= REC_MAX_MS) { finishRecording(toy); say('Recording stopped at the 30-minute limit.'); }
}
function finishRecording(toy) {
  const rec = toy.rec;
  toy.rec = null;
  if (!rec || rec.tracks[0].length < 5) {
    toy.ui.recTime.textContent = '';
    say('Recording was too short to save.');
    refreshRecUI(toy);
    return;
  }
  // One track if every motor did the same thing.
  const same = rec.tracks.every((t) => t.every((v, i) => v === rec.tracks[0][i]));
  toy.recDraft = { tracks: same ? [rec.tracks[0]] : rec.tracks, ms: rec.tracks[0].length * REC_STEP_MS };
  const count = recordings.filter((r) => r.toyKey === toy.key).length + 1;
  toy.ui.recName.value = `${shownName(toy)} ${count}`;
  toy.ui.recTime.textContent = `${fmtTime(toy.recDraft.ms)} recorded`;
  refreshRecUI(toy);
  toy.ui.recName.focus();
  toy.ui.recName.select();
}
function keepRecording(toy) {
  const name = toy.ui.recName.value.trim();
  if (!name) { toy.ui.recName.focus(); return; }
  const p = { id: `r${Date.now().toString(36)}`, name, stepMs: REC_STEP_MS, tracks: toy.recDraft.tracks, toyKey: toy.key, recorded: true };
  recordings.push(p);
  if (!saveRecordings()) {
    recordings.pop();
    say('Not enough browser storage to save this recording. Try a shorter one or delete old ones.', true);
    return;
  }
  toy.recDraft = null;
  toy.ui.recTime.textContent = '';
  refreshRecUI(toy);
  // Switch to it, stopped: press Start to play it.
  toy.mode = 'pattern';
  toy.patternId = p.id;
  toy.phase = 0;
  toy.running = false;
  setStrength(toy, 100);
  syncToyUI(toy);
  say(`Saved “${name}” for ${shownName(toy)}. It's selected under Pattern (marked ●) — press Start to play it.`);
}
// "Vibe + Thrust", "Vibe 1 + Vibe 2": what a toy's motors are, for the Copy to list.
const motorSummary = (t) => Array.from({ length: t.motors }, (_, m) => motorTitle(t, m)).join(' + ');
// A recording's tracks laid onto another toy's motors. Same kind first: the target's 1st Vibe gets the source's
// 1st Vibe track, its 2nd Vibe the 2nd (or the last one there is). A motor of a kind the source doesn't have
// follows the source's first motor. Returns the tracks and the target motors that had no match.
function mapTracks(rec, from, to) {
  if (rec.tracks.length === 1) return { tracks: [[...rec.tracks[0]]], unmatched: [] };
  const n = rec.tracks.length;
  const seen = {};
  const unmatched = [];
  const tracks = Array.from({ length: to.motors }, (_, m) => {
    const type = to.motorTypes[m];
    const k = (seen[type] = (seen[type] ?? -1) + 1);
    const same = Array.from({ length: n }, (_, i) => i).filter((i) => from.motorTypes[i] === type);
    if (!same.length) unmatched.push(m);
    return [...rec.tracks[same.length ? same[Math.min(k, same.length - 1)] : 0]];
  });
  const one = tracks.every((t) => t.every((v, i) => v === tracks[0][i]));
  return { tracks: one ? [tracks[0]] : tracks, unmatched };
}
function copyRecording(rec, from, targets) {
  if (!rec?.recorded || !targets.length) return;
  const added = [];
  const notes = [];
  targets.forEach((to, i) => {
    const { tracks, unmatched } = mapTracks(rec, from, to);
    const taken = new Set(recordings.filter((r) => r.toyKey === to.key).map((r) => r.name));
    let name = rec.name;
    for (let c = 2; taken.has(name); c++) name = `${rec.name} (${c})`;
    added.push({ id: `r${Date.now().toString(36)}${i}`, name, stepMs: rec.stepMs, tracks, toyKey: to.key, recorded: true });
    if (unmatched.length) {
      notes.push(`${shownName(to)}'s ${unmatched.map((m) => motorTitle(to, m)).join(' and ')} had no match, so it follows ${motorTitle(from, 0)}`);
    }
  });
  recordings.push(...added);
  if (!saveRecordings()) {
    recordings = recordings.filter((r) => !added.includes(r));
    saveRecordings();
    say('Not enough browser storage to copy this recording. Delete some old ones first.', true);
    return;
  }
  const where = targets.length === 1 ? shownName(targets[0]) : `${targets.length} toys`;
  say(`Copied “${rec.name}” to ${where}. It's in their Pattern list marked ●.` +
    (notes.length ? ` ${notes.join('; ')} (turn it off under Motors if you like).` : ''));
}
function discardRecording(toy) {
  toy.recDraft = null;
  toy.ui.recTime.textContent = '';
  refreshRecUI(toy);
}
function refreshRecUI(toy) {
  const { ui } = toy;
  ui.rec.textContent = toy.rec ? '■ Stop rec' : '● Record';
  ui.rec.classList.toggle('recording', !!toy.rec);
  ui.recSave.hidden = !toy.recDraft;
}

// ---------- start / stop ----------
function setRunning(toy, on) {
  toy.running = on;
  refreshRunUI(toy);
  if (on) { keeper.blocked = false; updateKeeper(); }   // a tap on Start may bring the phone notification back
}
function refreshRunUI(toy) {
  const btn = toy.ui?.run;
  if (!btn) return;
  btn.textContent = toy.running ? 'Stop' : 'Start';
  btn.setAttribute('aria-pressed', String(toy.running));
  toy.ui.running.hidden = !toyRunning(toy) || toy.motors === 0;
}
// Full stop (STOP ALL, leaving the app): motors, suction and heat.
function stopToy(toy) {
  if (toy.rec) finishRecording(toy);
  toy.running = false;   // keeps mode, sliders and motor On/Off as they were; Start carries on
  const heatWasOn = toy.heat;
  const suckWasOn = toy.suck > 0;
  const extrasWereOn = extrasOn(toy);
  toy.heat = false;
  toy.suck = 0;
  for (const k of extrasWereOn) toy.extraOn[k] = false;
  syncToyUI(toy);
  renderFeatures(toy);
  if (!toy.connected) return;
  toy.lastHex = toHex(STOP_BYTES);
  toy.lastSentAt = performance.now();
  if (toy.motors > 0) send(toy, STOP_BYTES, true);
  if (suckWasOn) sendRepeated(toy, SUCK_OFF);
  if (heatWasOn) sendRepeated(toy, HEAT_OFF);
  for (const k of extrasWereOn) sendRepeated(toy, EXTRAS[k].off);
}
function extrasOn(toy) { return Object.keys(EXTRAS).filter((k) => toy.extraOn[k]); }
function stopAll() {
  if (live.rec) stopPatternRec();
  for (const g of toyGroups) groupRun(g).running = false;
  for (const toy of toys.values()) stopToy(toy);
  refreshGroupCards();
  say('All toys stopped.');
}
// Best effort: stop everything if the page is closed.
window.addEventListener('pagehide', () => {
  for (const toy of toys.values()) {
    if (!toy.connected) continue;
    for (const c of toy.writeChars) {
      try {
        if (toy.motors > 0) c.writeValueWithoutResponse(STOP_BYTES);
        if (toy.suck) c.writeValueWithoutResponse(hexToBytes(SUCK_OFF));
        if (toy.heat) c.writeValueWithoutResponse(hexToBytes(HEAT_OFF));
        for (const k of extrasOn(toy)) c.writeValueWithoutResponse(hexToBytes(EXTRAS[k].off));
      } catch { /* page is going away */ }
    }
  }
});

// Switch-type commands are sent 3 times, like the official app does.
function sendRepeated(toy, hex) {
  const bytes = hexToBytes(hex);
  for (let i = 0; i < 3; i++) send(toy, bytes, true);
}
function setExtra(toy, name, on) {
  toy.extraOn[name] = on;
  sendRepeated(toy, on ? EXTRAS[name].on : EXTRAS[name].off);
  renderFeatures(toy);
}
function setHeat(toy, on) {
  toy.heat = on;
  sendRepeated(toy, on ? HEAT_ON : HEAT_OFF);
  renderFeatures(toy);
}
function setSuction(toy, level) {
  toy.suck = level;
  sendRepeated(toy, suckCmd(level));
  renderFeatures(toy);
}

function disconnectToy(toy) {
  toy.manualStop = true;
  if (toy.rec) finishRecording(toy);
  const done = () => { try { toy.device?.gatt.disconnect(); } catch { /* already gone */ } };
  if (toy.connected) {
    const cmds = toy.motors > 0 ? [STOP_BYTES] : [];
    if (toy.suck) cmds.push(hexToBytes(SUCK_OFF));
    if (toy.heat) cmds.push(hexToBytes(HEAT_OFF));
    for (const k of extrasOn(toy)) { cmds.push(hexToBytes(EXTRAS[k].off)); toy.extraOn[k] = false; }
    toy.heat = false;
    toy.suck = 0;
    (async () => {
      for (const bytes of cmds) {
        await Promise.allSettled(toy.writeChars.map((c) => c.writeValueWithoutResponse(bytes)));
      }
    })().finally(done);
  } else {
    done();
  }
  toy.connected = false;
  refreshToyState(toy);
}

function forgetToy(toy) {
  disconnectToy(toy);
  try { toy.device?.forget?.(); } catch { /* optional API */ }
  toys.delete(toy.key);
  delete toySettings[toy.key];
  store.set('toydeck.toys', toySettings);
  recordings = recordings.filter((r) => r.toyKey !== toy.key);
  saveRecordings();
  if (toyGroups.some((g) => g.members.includes(toy.key))) {
    for (const g of toyGroups) g.members = g.members.filter((k) => k !== toy.key);
    saveGroups();
  }
  if (fullToy === toy) leaveFullScreen();
  toy.ui.el.remove();
  $('#empty').hidden = toys.size > 0;
  updateCount();
  say(`Forgot ${shownName(toy)} and its recordings.`);
}

// ---------- UI ----------
const toysEl = $('#toys');
const tpl = $('#toy-tpl');

function setStrength(toy, pct) {
  toy.pStrength = pct / 100;
  toy.ui.pstrength.value = String(pct);
  toy.ui.pstrengthOut.value = `${pct}%`;
}

// Toy pictures, looked up by the toy's Bluetooth name. To add one: put the image in toys/
// (and in FILES in sw.js) and add a line here. The key is the name lowercased with only letters and digits.
const TOY_PICS = {
  jdukedazzle: 'toys/j-dukedazzle.webp',   // J-DukeDazzle3 matches by prefix
  jeudora: 'toys/j-eudora.webp',
  jfaunus: 'toys/j-faunus.webp',
  jflamewing: 'toys/j-flamewing.webp',
  jphantom: 'toys/j-phantom.webp',
  jpetalwish: 'toys/j-petalwish.webp',   // J-Petalwish2 etc. match by prefix
  jpinhead: 'toys/j-pinhead.webp',
  jpunch: 'toys/j-punch.webp',
  jringstar: 'toys/j-ringstar.webp',
  jrhythmic3: 'toys/j-rhythmic3.webp',
  jrosella: 'toys/j-rosella.webp',       // J-ROSELLA2 matches by prefix
  jroyaleye: 'toys/j-royaleye.webp',
  jvibtrefoil: 'toys/j-vibtrefoil.webp',
  jviele: 'toys/j-viele.webp',
  jvividwings: 'toys/j-vividwings.webp',
};
const FALLBACK_PIC = 'icons/icon.svg';
function toyPicture(name) {
  let n = String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!TOY_PICS[n] && !Object.keys(TOY_PICS).some((k) => n.startsWith(k))) n = 'j' + n;   // named without "J-" ("Petalwish2")
  if (TOY_PICS[n]) return TOY_PICS[n];
  // Names sometimes carry a suffix ("J-Phantom-2", "J-Phantom 01"): longest key the name starts with wins.
  const key = Object.keys(TOY_PICS).filter((k) => n.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  return key ? TOY_PICS[key] : null;
}

function renderToyName(toy) {
  const { ui } = toy;
  if (!ui) return;
  ui.name.textContent = shownName(toy);
  const pic = toyPicture(toy.name);
  const src = pic ?? FALLBACK_PIC;
  if (ui.pic.getAttribute('src') !== src) ui.pic.src = src;
  ui.el.classList.toggle('no-pic', !pic);
  if (ui.head) setCollapsed(toy, toy.collapsed);   // refresh the tooltip with the new name
}

function setCollapsed(toy, collapsed) {
  toy.collapsed = collapsed;
  const { ui } = toy;
  if (!ui) return;
  ui.el.classList.toggle('collapsed', collapsed);
  ui.body.hidden = collapsed;
  ui.head.setAttribute('aria-expanded', String(!collapsed));
  ui.head.title = collapsed ? `Open ${shownName(toy)}'s controls` : `Minimize ${shownName(toy)}`;
  ui.hint.textContent = collapsed ? 'Tap to open controls' : '';
}

// Full screen: one toy card fills the screen; the same button (or Escape, or the phone's Back) brings it back.
// A history entry is pushed so Android's Back leaves full screen instead of closing the app.
let fullToy = null;
function setFullScreen(toy, on) {
  const { ui } = toy;
  if (!ui) return;
  if (on) {
    if (fullToy && fullToy !== toy) setFullScreen(fullToy, false);
    toy.collapsedBeforeFull = toy.collapsed;
    setCollapsed(toy, false);
    if (!history.state?.toydeckFull) history.pushState({ toydeckFull: true }, '');
  }
  ui.el.classList.toggle('fullscreen', on);
  document.body.classList.toggle('has-fullscreen', on);
  ui.full.setAttribute('aria-pressed', String(on));
  ui.full.title = on ? 'Back to normal size' : 'Full screen';
  ui.full.setAttribute('aria-label', ui.full.title);
  ui.fullStop.hidden = !on;
  fullToy = on ? toy : null;
  if (on) ui.el.scrollTop = 0;
  else {
    setCollapsed(toy, toy.collapsedBeforeFull ?? toy.collapsed);
    if (ui.el.isConnected) ui.el.scrollIntoView({ block: 'nearest' });
  }
}
function leaveFullScreen() {
  if (!fullToy) return;
  if (history.state?.toydeckFull) history.back();   // popstate does the rest
  else setFullScreen(fullToy, false);
}
addEventListener('popstate', () => { if (fullToy && !history.state?.toydeckFull) setFullScreen(fullToy, false); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && fullToy && !e.target.closest?.('input:not([type="range"]), select, textarea')) leaveFullScreen();
});

function buildToyCard(toy) {
  const el = tpl.content.firstElementChild.cloneNode(true);
  const ui = {
    el,
    head: $('.toy-head', el),
    body: $('.toy-body', el),
    pic: $('.toy-pic', el),
    hint: $('.toy-hint', el),
    running: $('.running', el),
    groupTag: $('.group-tag', el),
    groupNote: $('.in-group-note', el),
    groupName: $('.in-group-name', el),
    name: $('.toy-name', el),
    badge: $('.badge', el),
    radios: el.querySelectorAll('.seg input'),
    manual: $('.manual-ui', el),
    pattern: $('.pattern-ui', el),
    link: $('.link', el),
    sliders: $('.motor-sliders', el),
    rec: $('.rec', el),
    recTime: $('.rec-time', el),
    recSave: $('.rec-save', el),
    recName: $('.rec-name', el),
    patternSel: $('.pattern', el),
    pmotors: $('.pmotors', el),
    pmotorBtns: $('.pmotor-btns', el),
    pdelete: $('.pdelete', el),
    pcopy: $('.pcopy', el),
    pcopyRow: $('.pcopy-row', el),
    pcopyTo: $('.pcopy-to', el),
    prename: $('.prename', el),
    prenameRow: $('.prename-row', el),
    prenameInput: $('.prename-input', el),
    preview: $('.preview', el),
    shuffleNow: $('.shuffle-now', el),
    pstrength: $('.pstrength', el),
    pstrengthOut: $('.pstrength-out', el),
    pspeed: $('.pspeed', el),
    pspeedOut: $('.pspeed-out', el),
    offset: $('.offset', el),
    motors: $('.motors', el),
    minpowers: $('.minpowers', el),
    debug: $('.debug', el),
    connect: $('.connect', el),
    disconnect: $('.disconnect', el),
    battery: $('.battery', el),
    features: $('.features', el),
    heatRow: $('.heat-row', el),
    heatBtn: $('.heat-toggle', el),
    suckRow: $('.suck-row', el),
    levels: $('.levels', el),
    hasHeat: $('.has-heat', el),
    hasSuck: $('.has-suck', el),
    suckLevels: $('.suck-levels', el),
    run: $('.run', el),
    strengthRow: $('.strength-row', el),
    strengthBtn: $('.pstrength-toggle', el),
    speedRow: $('.speed-row', el),
    speedBtn: $('.pspeed-toggle', el),
    full: $('.full-btn', el),
    fullStop: $('.full-stop', el),
  };
  toy.ui = ui;
  ui.full.addEventListener('click', () => (fullToy === toy ? leaveFullScreen() : setFullScreen(toy, true)));
  ui.fullStop.addEventListener('click', () => stopAll());
  ui.run.addEventListener('click', () => setRunning(toy, !toy.running));
  ui.strengthBtn.addEventListener('click', () => { toy.strengthOn = !toy.strengthOn; refreshPatternToggles(toy); });
  ui.speedBtn.addEventListener('click', () => { toy.speedOn = !toy.speedOn; refreshPatternToggles(toy); });
  ui.heatBtn.addEventListener('click', () => setHeat(toy, !toy.heat));
  ui.hasHeat.checked = toy.hasHeat;
  ui.hasSuck.checked = toy.hasSuck;
  ui.suckLevels.value = String(toy.suckLevels);
  ui.hasHeat.addEventListener('change', () => {
    toy.hasHeat = ui.hasHeat.checked;
    if (!toy.hasHeat && toy.heat) setHeat(toy, false);
    saveToySettings(toy);
    renderFeatures(toy);
  });
  ui.hasSuck.addEventListener('change', () => {
    toy.hasSuck = ui.hasSuck.checked;
    if (!toy.hasSuck && toy.suck) setSuction(toy, 0);
    saveToySettings(toy);
    renderFeatures(toy);
  });
  ui.suckLevels.addEventListener('change', () => {
    toy.suckLevels = +ui.suckLevels.value;
    if (toy.suck > toy.suckLevels) setSuction(toy, toy.suckLevels);
    saveToySettings(toy);
    renderFeatures(toy);
  });
  renderToyName(toy);
  ui.pic.addEventListener('error', () => {
    if (!ui.pic.src.endsWith(FALLBACK_PIC)) { ui.pic.src = FALLBACK_PIC; ui.el.classList.add('no-pic'); }
  });
  ui.head.addEventListener('click', () => { if (fullToy !== toy) setCollapsed(toy, !toy.collapsed); });
  const group = `mode-${toy.key}`;
  ui.radios.forEach((r) => {
    r.name = group;
    r.addEventListener('change', () => {
      if (toy.rec) finishRecording(toy);
      toy.mode = r.value;
      toy.phase = 0;
      toy.running = false;   // switching Manual/Pattern always starts stopped
      syncToyUI(toy);
    });
  });
  ui.link.checked = toy.linked;
  ui.link.addEventListener('change', () => { toy.linked = ui.link.checked; saveToySettings(toy); renderSliders(toy); });
  ui.rec.addEventListener('click', () => (toy.rec ? finishRecording(toy) : startRecording(toy)));
  $('.rec-keep', el).addEventListener('click', () => keepRecording(toy));
  $('.rec-discard', el).addEventListener('click', () => discardRecording(toy));
  ui.recName.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); keepRecording(toy); } });
  fillPatternSelect(ui.patternSel, toy);
  ui.patternSel.addEventListener('change', () => {
    toy.patternId = ui.patternSel.value;
    ui.prenameRow.hidden = true;
    toy.phase = 0;
    toy.shuf = null;   // Shuffle starts with a fresh pick
    if (findPattern(toy.patternId).recorded) setStrength(toy, 100);
    syncToyUI(toy);
  });
  // Rename a drawn pattern or a recording (built-ins can't be renamed). Drawn patterns are shared, so every toy's list follows.
  const closeRename = () => { ui.prenameRow.hidden = true; };
  ui.prename.addEventListener('click', () => {
    ui.prenameRow.hidden = false;
    ui.prenameInput.value = findPattern(toy.patternId).name;
    ui.prenameInput.focus();
    ui.prenameInput.select();
  });
  const doRename = () => {
    const name = ui.prenameInput.value.trim();
    if (!name) { ui.prenameInput.focus(); return; }
    const old = findPattern(toy.patternId).name;
    if (renamePattern(toy.patternId, name)) say(`Renamed “${old}” to “${name}”.`);
    closeRename();
  };
  $('.prename-save', el).addEventListener('click', doRename);
  $('.prename-cancel', el).addEventListener('click', closeRename);
  ui.prenameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doRename(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeRename(); }
  });
  // Copy a recording to other toys: each motor gets the track of the same kind (Vibe → Vibe, Thrust → Thrust).
  ui.pcopy.addEventListener('click', () => {
    const others = [...toys.values()].filter((t) => t !== toy && t.motors > 0);
    if (!others.length) { say('Add another toy first, then you can copy recordings to it.'); return; }
    ui.prenameRow.hidden = true;
    ui.pcopyTo.replaceChildren(
      ...(others.length > 1 ? [new Option('All other toys', '__all')] : []),
      ...others.map((t) => new Option(`${shownName(t)} (${motorSummary(t)})`, t.key)),
    );
    ui.pcopyRow.hidden = false;
  });
  $('.pcopy-cancel', el).addEventListener('click', () => { ui.pcopyRow.hidden = true; });
  $('.pcopy-save', el).addEventListener('click', () => {
    const v = ui.pcopyTo.value;
    const targets = [...toys.values()].filter((t) => t !== toy && t.motors > 0 && (v === '__all' || t.key === v));
    ui.pcopyRow.hidden = true;
    copyRecording(findPattern(toy.patternId), toy, targets);
  });
  ui.pdelete.addEventListener('click', () => confirmTap(ui.pdelete, 'Tap again to delete', () => {
    const p = findPattern(toy.patternId);
    recordings = recordings.filter((r) => r.id !== p.id);
    toy.patternId = BUILTIN[0].id;
    saveRecordings();
    syncToyUI(toy);
    say(`Deleted “${p.name}”.`);
  }));
  ui.pstrength.addEventListener('input', () => setStrength(toy, +ui.pstrength.value));
  ui.pspeed.addEventListener('input', () => { toy.pSpeed = ui.pspeed.value / 100; ui.pspeedOut.value = `${toy.pSpeed.toFixed(2)}×`; });
  ui.offset.addEventListener('change', () => { toy.offset = ui.offset.checked; });
  ui.motors.value = String(toy.motors);
  ui.motors.addEventListener('change', () => {
    if (toy.rec) finishRecording(toy);
    if (+ui.motors.value === 0 && toy.motors > 0) {   // no motors left: stop the ones that may be running
      toy.running = false;
      if (toy.connected) send(toy, STOP_BYTES, true);
    }
    toy.motors = +ui.motors.value;
    toy.slots = fitSlots(toy.slots, toy.motors);
    saveToySettings(toy);
    syncToyUI(toy);
  });
  el.querySelectorAll('[data-has-extra]').forEach((cb) => {
    const k = cb.dataset.hasExtra;
    cb.checked = toy.hasExtra[k];
    cb.addEventListener('change', () => {
      toy.hasExtra[k] = cb.checked;
      if (!cb.checked && toy.extraOn[k]) setExtra(toy, k, false);
      saveToySettings(toy);
      renderFeatures(toy);
    });
  });
  ui.connect.addEventListener('click', () => connectSaved(toy));
  ui.disconnect.addEventListener('click', () => disconnectToy(toy));
  $('.leave-group', el).addEventListener('click', () => {
    const g = groupOf(toy);
    if (g) { setMember(g, toy, false); say(`${shownName(toy)} left ${g.name}. It's stopped; tap Start to run it on its own.`); }
  });
  const forgetBtn = $('.forget', el);
  forgetBtn.addEventListener('click', () => confirmTap(forgetBtn, 'Tap again — also deletes its recordings', () => forgetToy(toy)));
  $('#empty').hidden = true;
  toysEl.append(el);
  setCollapsed(toy, toy.collapsed);
  syncToyUI(toy);
  renderFeatures(toy);
  refreshToyState(toy);
}

function renderFeatures(toy) {
  const { ui } = toy;
  if (!ui) return;
  const extras = Object.keys(EXTRAS).filter((k) => toy.hasExtra[k]);
  ui.features.hidden = !toy.hasHeat && !toy.hasSuck && !extras.length;
  const extraButtons = extras.map((k) => {
    const row = document.createElement('div');
    row.className = 'feature';
    const name = document.createElement('span');
    name.textContent = EXTRAS[k].label;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'motor-toggle';
    b.textContent = toy.extraOn[k] ? 'On' : 'Off';
    b.setAttribute('aria-pressed', String(toy.extraOn[k]));
    b.setAttribute('aria-label', `${EXTRAS[k].label} on or off`);
    b.addEventListener('click', () => setExtra(toy, k, !toy.extraOn[k]));
    row.append(name, b);
    return row;
  });
  $('.extra-rows', ui.el).replaceChildren(...extraButtons.map((r) => r));
  ui.heatRow.hidden = !toy.hasHeat;
  ui.heatBtn.textContent = toy.heat ? 'On' : 'Off';
  ui.heatBtn.setAttribute('aria-pressed', String(toy.heat));
  ui.suckRow.hidden = !toy.hasSuck;
  const buttons = Array.from({ length: toy.suckLevels + 1 }, (_, level) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = level === 0 ? 'Off' : String(level);
    b.setAttribute('aria-pressed', String(toy.suck === level));
    b.setAttribute('aria-label', level === 0 ? 'Suction off' : `Suction level ${level}`);
    b.addEventListener('click', () => setSuction(toy, level));
    return b;
  });
  ui.levels.replaceChildren(...buttons);
  const disabled = !toy.connected;
  ui.heatBtn.disabled = disabled;
  buttons.forEach((b) => { b.disabled = disabled; });
  extraButtons.forEach((r) => { $('button', r).disabled = disabled; });
}

function updateBattery(toy) {
  const el = toy.ui?.battery;
  if (!el) return;
  const known = toy.connected && toy.battery != null;
  el.hidden = !known;
  if (!known) return;
  el.textContent = `Battery ${toy.battery}%`;
  el.classList.toggle('low', toy.battery < 20);
}

function renderSliders(toy) {
  const count = toy.motors === 0 ? 0 : toy.linked ? 1 : toy.motors;
  toy.ui.sliders.replaceChildren();
  for (let m = 0; m < count; m++) {
    const row = document.createElement('div');
    row.className = 'motor-row';
    const types = toy.linked ? new Set(toy.motorTypes.slice(0, toy.motors)) : new Set([toy.motorTypes[m]]);
    if (types.size === 1) row.classList.add(`type-${[...types][0]}`);   // slider colour: vibe green, thrust orange...
    const label = document.createElement('label');
    label.className = 'slider-label';
    const title = toy.linked ? linkedTitle(toy) : motorTitle(toy, m);
    const locked = overridden(toy, m);
    const motor = toy.linked ? 0 : m;
    const pct = Math.round((locked ? effectiveLevel(toy, motor) : limitLevel(toy, m, toy.levels[m])) * 100);
    label.innerHTML = `<span><span class="motor-name">${title}</span><output>${locked ? `All toys ${pct}%` : `${pct}%`}</output></span>`
      + `<div class="range-wrap"><input type="range" min="0" max="100" value="${pct}"></div>`;
    const input = $('input', label);
    const out = $('output', label);
    const lockBtn = locked ? null : addLimitBrackets(toy, m, $('.range-wrap', label), input, out, title);
    if (locked) {
      input.disabled = true;   // the All toys panel sets this level (Override); turn Override off to use this slider
      row.classList.add('overridden');
      row.title = 'Set by the All toys panel (Override is on)';
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'motor-toggle';
    btn.setAttribute('aria-label', `${title} on or off`);
    const setOn = (on) => {
      if (toy.linked) toy.enabled.fill(on); else toy.enabled[m] = on;
      btn.textContent = on ? 'On' : 'Off';
      btn.setAttribute('aria-pressed', String(on));
      row.classList.toggle('off', !on);
    };
    setOn(toy.enabled[m]);
    btn.addEventListener('click', () => setOn(!toy.enabled[m]));
    input.addEventListener('input', () => {
      if (input.dataset.hold !== undefined) { input.value = input.dataset.hold; return; }   // a bracket is being dragged
      const [lo, hi] = toy.limits[m];
      if (+input.value < lo || +input.value > hi) input.value = String(clamp(+input.value, lo, hi));   // never past a bracket
      const v = input.value / 100;
      if (toy.linked) toy.levels.fill(v); else toy.levels[m] = v;
      out.value = `${input.value}%`;
      if (!toy.enabled[m]) setOn(true);   // moving a slider switches its motor on
    });
    input.addEventListener('change', () => saveToySettings(toy));
    row.append(label, btn);
    if (lockBtn) { row.append(lockBtn); row.classList.add('has-lock'); }   // right of On/Off: away from the slider
    toy.ui.sliders.append(row);
  }
  toy.ui.link.closest('label').hidden = toy.motors < 2;
}

// The [ and ] on a motor slider: drag them in to set the lowest and highest level that slider can reach,
// so a slip of the finger can't go past them (handy while recording). Linked sliders set every motor's limits.
const THUMB_PX = 16;   // native range thumb width: brackets sit just outside the thumb at each limit
const LOCK_SVG = (closed) => `<svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true"><rect x="3" y="7" width="10" height="8" rx="1.5" fill="currentColor"/>`
  + `<path d="${closed ? 'M5 7V5a3 3 0 0 1 6 0v2' : 'M5 7V5a3 3 0 0 1 5.8-1'}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
// Padlocks only change on a press-and-hold (or Enter/Space from a keyboard). A quick tap, a brush while scrolling
// or a near-miss reaching for On/Off does nothing but show a hint, so a lock can't flip by accident.
const LOCK_HOLD_MS = 600;
function holdToToggle(btn, toggle) {
  let timer = 0;
  let start = null;
  let held = false;
  const cancel = () => { clearTimeout(timer); timer = 0; start = null; btn.classList.remove('holding'); };
  btn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    held = false;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
    btn.classList.add('holding');   // fills up while held
    timer = setTimeout(() => { cancel(); held = true; toggle(); navigator.vibrate?.(30); }, LOCK_HOLD_MS);
  });
  btn.addEventListener('pointermove', (e) => {
    if (start && e.pointerId === start.id && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 12) cancel();   // finger is scrolling
  });
  for (const t of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(t, cancel);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());   // long-press menu on phones
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    if (e.detail === 0) { toggle(); return; }   // keyboard: already deliberate
    if (!held) say('Hold the padlock for a moment to lock or unlock it.');
    held = false;
  });
}
function addLimitBrackets(toy, m, wrap, input, out, title) {
  // Lock: once the limits are right, lock them so the brackets can't be moved by accident. The slider still works.
  const lockBtn = document.createElement('button');
  lockBtn.type = 'button';
  lockBtn.className = 'lim-lock';
  const isLocked = () => toy.limitLocks[m];
  const drawLock = () => {
    const on = isLocked();
    lockBtn.innerHTML = LOCK_SVG(on);
    lockBtn.setAttribute('aria-pressed', String(on));
    lockBtn.setAttribute('aria-label', `${title} limits ${on ? 'locked: hold to unlock' : 'unlocked: hold to lock'}`);
    lockBtn.title = on ? 'Limits locked — hold to unlock' : 'Hold to lock these limits';
    wrap.classList.toggle('lim-locked', on);
    for (const h of Object.values(handles)) {
      h.tabIndex = on ? -1 : 0;
      h.setAttribute('aria-disabled', String(on));
    }
  };
  holdToToggle(lockBtn, () => {
    const on = !isLocked();
    if (toy.linked) toy.limitLocks.fill(on); else toy.limitLocks[m] = on;
    hideTip();
    drawLock();
    saveToySettings(toy);
  });
  const shade = [document.createElement('i'), document.createElement('i')];
  shade[0].className = 'lim-shade lo';
  shade[1].className = 'lim-shade hi';
  const mk = (side) => {
    const h = document.createElement('span');
    h.className = `lim lim-${side}`;
    h.tabIndex = 0;
    h.setAttribute('role', 'slider');
    h.setAttribute('aria-label', `${title} ${side === 'lo' ? 'lowest' : 'highest'} level`);
    h.setAttribute('aria-valuemin', '0');
    h.setAttribute('aria-valuemax', '100');
    return h;
  };
  const handles = { lo: mk('lo'), hi: mk('hi') };
  const pos = (p) => `calc(${THUMB_PX / 2}px + (100% - ${THUMB_PX}px) * ${p / 100})`;
  // Number bubble above the slider while it's held: "Min 30%" / "Max 70%" on a bracket, the level on the thumb.
  const tip = document.createElement('b');
  tip.className = 'lim-tip';
  tip.setAttribute('aria-hidden', 'true');
  let tipFor = null;   // 'lo' | 'hi' | 'level' while shown
  let tipTimer = 0;
  const updateTip = () => {
    if (!tipFor) return;
    const [lo, hi] = toy.limits[m];
    const p = tipFor === 'lo' ? lo : tipFor === 'hi' ? hi : clamp(+input.value, lo, hi);
    tip.textContent = tipFor === 'lo' ? `Min ${p}%` : tipFor === 'hi' ? `Max ${p}%` : `${p}%`;
    const edge = tipFor === 'lo' ? ` - ${THUMB_PX / 2}px` : tipFor === 'hi' ? ` + ${THUMB_PX / 2}px` : '';
    tip.style.left = `calc(${pos(p)}${edge})`;
    tip.style.translate = `${-p}% 0`;   // centred mid-track, kept inside the slider at either end
  };
  const showTip = (kind, ms = 0) => {
    clearTimeout(tipTimer);
    tipFor = kind;
    updateTip();
    tip.classList.add('show');
    if (ms) tipTimer = setTimeout(hideTip, ms);
  };
  const hideTip = () => { clearTimeout(tipTimer); tipFor = null; tip.classList.remove('show'); };
  input.addEventListener('pointerdown', () => {
    showTip('level');
    addEventListener('pointerup', hideTip, { once: true });
    addEventListener('pointercancel', hideTip, { once: true });
  });
  input.addEventListener('input', updateTip);
  input.addEventListener('change', () => { if (tipFor === 'level') hideTip(); });
  const draw = () => {
    const [lo, hi] = toy.limits[m];
    handles.lo.style.left = `calc(${pos(lo)} - ${THUMB_PX / 2}px)`;
    handles.hi.style.left = `calc(${pos(hi)} + ${THUMB_PX / 2}px)`;
    handles.lo.setAttribute('aria-valuenow', String(lo));
    handles.hi.setAttribute('aria-valuenow', String(hi));
    shade[0].style.width = `calc(${pos(lo)} - ${THUMB_PX / 2}px)`;
    shade[1].style.left = `calc(${pos(hi)} + ${THUMB_PX / 2}px)`;
    wrap.classList.toggle('limited', lo > 0 || hi < 100);
    wrap.title = lo > 0 || hi < 100 ? `Limited to ${lo}–${hi}%` : '';
    updateTip();
  };
  const set = (side, p) => {
    const l = [...toy.limits[m]];
    if (side === 'lo') l[0] = clamp(Math.round(p), 0, l[1] - 1); else l[1] = clamp(Math.round(p), l[0] + 1, 100);
    if (toy.linked) toy.limits.forEach((_, i) => { toy.limits[i] = [...l]; }); else toy.limits[m] = l;
    // the level follows a bracket that's pushed past it
    const v = clamp(+input.value, l[0], l[1]);
    if (v !== +input.value) {
      input.value = String(v);
      if (toy.linked) toy.levels.fill(v / 100); else toy.levels[m] = v / 100;
      out.value = `${v}%`;
    }
    draw();
  };
  const startDrag = (side, e) => {
    const h = handles[side];
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    h.classList.add('dragging');
    input.dataset.hold = input.value;   // while a bracket is held the level can't jump (see renderSliders)
    showTip(side);
    const move = (ev) => {
      const r = input.getBoundingClientRect();
      const x = ev.clientX - r.left + (side === 'lo' ? THUMB_PX / 2 : -THUMB_PX / 2);   // the bracket is beside the thumb
      set(side, ((x - THUMB_PX / 2) / (r.width - THUMB_PX)) * 100);
      input.dataset.hold = input.value;   // a bracket pushed past the level moves it on purpose
    };
    move(e);
    const up = () => {
      h.classList.remove('dragging');
      hideTip();
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
      h.removeEventListener('pointercancel', up);
      setTimeout(() => { delete input.dataset.hold; }, 0);   // after any late input/change from the same touch
      saveToySettings(toy);
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
    h.addEventListener('pointercancel', up);
  };
  // A finger aimed at a bracket that lands just beside it, on the slider track, would make the level jump there
  // (to 0 next to a [ at the far left, which stops the motor). Presses near a bracket, and nearer it than the
  // thumb, grab the bracket instead.
  const NEAR_PX = 22;
  let grabbed = false;
  const nearBracket = (x) => {
    if (isLocked()) return null;
    const dist = (el) => { const b = el.getBoundingClientRect(); return x < b.left ? b.left - x : x > b.right ? x - b.right : 0; };
    const r = input.getBoundingClientRect();
    const thumbX = r.left + THUMB_PX / 2 + (r.width - THUMB_PX) * (+input.value / 100);
    const dThumb = Math.max(0, Math.abs(x - thumbX) - THUMB_PX / 2);
    const best = ['lo', 'hi'].map((s) => [s, dist(handles[s])]).sort((a, b) => a[1] - b[1])[0];
    return best[1] <= NEAR_PX && best[1] < dThumb ? best[0] : null;
  };
  wrap.addEventListener('pointerdown', (e) => {
    grabbed = false;
    if (e.button !== 0 || e.target !== input) return;   // presses on the brackets themselves are handled below
    const side = nearBracket(e.clientX);
    if (!side) return;
    grabbed = true;
    e.stopPropagation();   // the slider never sees it
    startDrag(side, e);
  }, true);
  for (const t of ['touchstart', 'mousedown', 'click']) {
    wrap.addEventListener(t, (e) => { if (grabbed || input.dataset.hold !== undefined) e.preventDefault(); }, { capture: true, passive: false });
  }
  for (const [side, h] of Object.entries(handles)) {
    h.addEventListener('click', (e) => e.preventDefault());   // inside the label: don't hand the tap to the slider
    h.addEventListener('pointerdown', (e) => {
      if (isLocked()) return;
      grabbed = true;
      startDrag(side, e);
    });
    h.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10 }[e.key];
      if (!step || isLocked()) return;
      e.preventDefault();
      showTip(side, 1200);
      set(side, toy.limits[m][side === 'lo' ? 0 : 1] + step * (e.shiftKey ? 10 : 1));
      saveToySettings(toy);
    });
  }
  wrap.append(shade[0], shade[1], handles.lo, handles.hi, tip);
  drawLock();
  draw();
  return lockBtn;   // the caller puts it at the end of the row
}

// Slider names: "Vibe" / "Thrust", numbered when a toy has two of the same kind.
function motorTitle(toy, m) {
  const type = toy.motorTypes[m];
  const same = Array.from({ length: toy.motors }, (_, i) => i).filter((i) => toy.motorTypes[i] === type);
  return same.length > 1 ? `${MOTOR_TYPES[type]} ${same.indexOf(m) + 1}` : MOTOR_TYPES[type];
}
function linkedTitle(toy) {
  const types = new Set(toy.motorTypes.slice(0, toy.motors));
  return types.size === 1 ? MOTOR_TYPES[[...types][0]] : 'All motors';
}

function renderSlotMap(toy) {
  const box = $('.slot-map', toy.ui.el);
  box.replaceChildren(...toy.slots.map((slot, m) => {
    const row = document.createElement('div');
    row.className = 'row wrap';
    const name = document.createElement('strong');
    name.textContent = `Motor ${m + 1}`;
    const typeLabel = document.createElement('label');
    typeLabel.className = 'inline';
    typeLabel.textContent = 'Type ';
    const typeSel = document.createElement('select');
    for (const [value, text] of Object.entries(MOTOR_TYPES)) typeSel.append(new Option(text, value));
    typeSel.value = toy.motorTypes[m];
    typeSel.addEventListener('change', () => {
      toy.motorTypes[m] = typeSel.value;
      saveToySettings(toy);
      renderSliders(toy);
      renderMinPowers(toy);   // names and colours follow the type
    });
    typeLabel.append(typeSel);
    const chLabel = document.createElement('label');
    chLabel.className = 'inline';
    chLabel.textContent = 'Channel ';
    const sel = document.createElement('select');
    for (let s = 1; s <= 4; s++) sel.append(new Option(String(s), String(s)));
    sel.value = String(slot);
    sel.addEventListener('change', () => { toy.slots[m] = +sel.value; saveToySettings(toy); });
    chLabel.append(sel);
    row.append(name, typeLabel, chLabel);
    return row;
  }));
  renderMinPowers(toy);
}

// Minimum power: one slider per motor, named and coloured like its level slider ("Vibe", "Thrust 2"...).
// Motors on one toy can stall at different levels, so each gets its own floor.
function renderMinPowers(toy) {
  const box = toy.ui.minpowers;
  box.hidden = toy.motors === 0;
  box.replaceChildren(...Array.from({ length: toy.motors }, (_, m) => {
    const row = document.createElement('div');
    row.className = `type-${toy.motorTypes[m]}`;
    const label = document.createElement('label');
    label.className = 'slider-label';
    label.innerHTML = `<span>${motorTitle(toy, m)} minimum <output>${toy.minPowers[m]}</output></span><input type="range" min="0" max="200" value="${toy.minPowers[m]}">`;
    const input = $('input', label);
    const out = $('output', label);
    input.setAttribute('aria-label', `${motorTitle(toy, m)} minimum power`);
    input.addEventListener('input', () => { toy.minPowers[m] = +input.value; out.value = input.value; });
    input.addEventListener('change', () => saveToySettings(toy));
    // Padlock: locked = this minimum can't be changed by accident (same orange/green padlock as the slider limits)
    const lock = document.createElement('button');
    lock.type = 'button';
    lock.className = 'lim-lock';
    const drawLock = () => {
      const on = toy.minLocks[m];
      lock.innerHTML = LOCK_SVG(on);
      lock.setAttribute('aria-pressed', String(on));
      lock.setAttribute('aria-label', `${motorTitle(toy, m)} minimum ${on ? 'locked: hold to unlock' : 'unlocked: hold to lock'}`);
      lock.title = on ? 'Minimum locked — hold to unlock' : 'Hold to lock this minimum';
      input.disabled = on;
      row.classList.toggle('min-locked', on);
    };
    holdToToggle(lock, () => {
      toy.minLocks[m] = !toy.minLocks[m];
      drawLock();
      saveToySettings(toy);
    });
    drawLock();
    row.classList.add('min-row');
    row.append(label, lock);
    return row;
  }));
}

// Pattern mode: one button per motor ("Vibe 1", "Thrust"…) choosing which motors the pattern drives.
// Works for built-ins, drawn patterns and recordings; saved per motor and synced. Hidden on one-motor toys.
function renderPatternMotors(toy) {
  const { ui } = toy;
  ui.pmotors.hidden = toy.motors < 2;
  ui.pmotorBtns.replaceChildren(...Array.from({ length: toy.motors }, (_, m) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pmotor type-${toy.motorTypes[m]}`;
    btn.textContent = motorTitle(toy, m);
    btn.setAttribute('aria-pressed', String(toy.patMotors[m]));
    btn.addEventListener('click', () => {
      toy.patMotors[m] = !toy.patMotors[m];
      saveToySettings(toy);
      renderPatternMotors(toy);
      ui.offset.closest('label').hidden = patternMotors(toy).length < 2 || !!findPattern(toy.patternId).tracks;
      if (!patternMotors(toy).length) say(`No motors chosen for ${shownName(toy)}'s pattern. Tap a motor under Motors to drive it.`);
    });
    return btn;
  }));
}

function refreshPatternToggles(toy) {
  const { ui } = toy;
  for (const [row, btn, on] of [[ui.strengthRow, ui.strengthBtn, toy.strengthOn], [ui.speedRow, ui.speedBtn, toy.speedOn]]) {
    btn.textContent = on ? 'On' : 'Off';
    btn.setAttribute('aria-pressed', String(on));
    row.classList.toggle('off', !on);
  }
}

function syncToyUI(toy) {
  const { ui } = toy;
  ui.radios.forEach((r) => { r.checked = r.value === toy.mode; });
  const g = groupOf(toy);
  ui.groupNote.hidden = !g;
  ui.groupName.textContent = g?.name ?? '';
  ui.groupTag.hidden = !g;
  ui.groupTag.textContent = g ? `Group: ${g.name}` : '';
  const noMotors = toy.motors === 0 || !!g;   // no motors (suction-only toy) or in a group: just its feature controls
  $('.mode-row', ui.el).hidden = noMotors;
  ui.manual.hidden = noMotors || toy.mode !== 'manual';
  ui.rec.hidden = noMotors || toy.mode !== 'manual';   // Record lives in the mode row now
  ui.pattern.hidden = noMotors || toy.mode !== 'pattern';
  const p = findPattern(toy.patternId);
  ui.offset.closest('label').hidden = patternMotors(toy).length < 2 || !!p.tracks;
  fillPatternSelect(ui.patternSel, toy);
  refreshPatternButtons(toy);
  renderSliders(toy);
  renderSlotMap(toy);
  refreshRecUI(toy);
  refreshRunUI(toy);
  refreshPatternToggles(toy);
  renderPatternMotors(toy);
  drawPreview(toy);
}

function refreshToyState(toy) {
  if (!toy.ui) return;
  const { ui } = toy;
  if (toy.connecting) setBadge(toy, 'Connecting…', '');
  else if (toy.connected) setBadge(toy, 'Connected', 'on');
  else setBadge(toy, toy.device ? 'Not connected' : 'Saved', 'off');
  ui.connect.hidden = toy.connected || toy.connecting;
  ui.disconnect.hidden = !toy.connected;
  ui.el.classList.toggle('offline', !toy.connected);
  renderFeatures(toy);
  updateBattery(toy);
  updateDebug(toy);
  updateCount();
}

function setBadge(toy, text, cls) {
  toy.ui.badge.textContent = text;
  toy.ui.badge.className = `badge ${cls}`;
}
function updateDebug(toy) {
  if (!toy.ui) return;
  toy.ui.debug.textContent = [
    `chars ${toy.charInfo || '—'}`,
    `sent ${toy.lastHex || '—'}`,
    toy.lastRx && `received ${toy.lastRx}`,
    toy.lastError && `error ${toy.lastError}`,
    toy.connected && toy.batteryNote,
  ].filter(Boolean).join(' · ');
}
function updateCount() {
  const all = [...toys.values()];
  const n = all.filter((t) => t.connected).length;
  $('#toy-count').textContent = all.length ? `${n} of ${all.length} connected` : 'No toys yet';
  $('#connect-all').hidden = !all.some((t) => !t.connected);
  updateWakeLock();
  renderGroups();
}

// ---------- phone behaviour ----------
// Keep the screen on while toys are connected and ToyDeck is on screen. Locking the phone or switching
// apps is fine with Run in background on (see below).
let wakeLock = null;
let wakeLockAsking = false;
async function updateWakeLock() {
  if (!('wakeLock' in navigator) || wakeLockAsking) return;
  const want = document.visibilityState === 'visible' && [...toys.values()].some((t) => t.connected);
  if (want && !wakeLock) {
    wakeLockAsking = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
      wakeLock = lock;
    } catch { /* battery saver or not allowed */ } finally { wakeLockAsking = false; }
    if (wakeLock && !(document.visibilityState === 'visible' && [...toys.values()].some((t) => t.connected))) updateWakeLock();   // changed meanwhile
  } else if (!want && wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}
// Run in background Off: on phones/tablets, stop the toys when ToyDeck leaves the screen.
const isTouchDevice = matchMedia('(pointer: coarse)').matches;
let stoppedInBackground = false;
document.addEventListener('visibilitychange', () => {
  const connected = [...toys.values()].some((t) => t.connected);
  if (document.visibilityState === 'hidden' && isTouchDevice && connected && !bgRun) {
    for (const toy of toys.values()) stopToy(toy);
    stoppedInBackground = true;
  } else if (document.visibilityState === 'visible' && stoppedInBackground) {
    stoppedInBackground = false;
    say('Toys were stopped while ToyDeck was in the background. Tap Start to carry on.');
  }
  updateWakeLock();
  updateKeeper();
});

function setBgRun(on) {
  bgRun = on;
  store.set('toydeck.bgRun', on);
  const btn = $('#bg-run');
  btn.textContent = `Run in background: ${on ? 'On' : 'Off'}`;
  btn.setAttribute('aria-pressed', String(on));
  updateKeeper();
}
$('#bg-run').addEventListener('click', () => {
  setBgRun(!bgRun);
  say(bgRun
    ? 'Toys keep running when you switch apps or lock the screen. STOP ALL is also in the phone\'s notification.'
    : 'Phones and tablets stop the toys when you leave ToyDeck.');
});
setBgRun(bgRun);

// Phones: while a toy is doing something and Run in background is on, play silent audio. Android then
// shows a "ToyDeck" media notification, which keeps Chrome alive in the background; its Pause/Stop
// button is STOP ALL. Another app taking the sound (a movie) pauses it; the toys keep going, and the
// next Start brings it back. Never restarted on its own, so it never pauses the other app.
function toysActive() {
  return [...toys.values()].some((t) => t.connected && (toyRunning(t) || liveTargets(t) || t.heat || t.suck > 0 || extrasOn(t).length));
}
function silentWavUrl(seconds, rate = 8000) {
  const n = seconds * rate;   // 8-bit mono: one byte per sample, 128 = silence
  const v = new DataView(new ArrayBuffer(44 + n));
  const str = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + n, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  str(36, 'data'); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([v], { type: 'audio/wav' }));
}
function keeperAudio() {
  if (keeper.audio) return keeper.audio;
  const a = new Audio(silentWavUrl(8));   // over 5 s, or Android shows no notification
  a.loop = true;
  a.addEventListener('pause', () => {
    if (!keeper.wantPaused) keeper.blocked = true;   // paused by Android or another app: leave it
    keeper.wantPaused = false;
  });
  const ms = navigator.mediaSession;
  const stopFromNotification = () => { stopAll(); updateKeeper(); };
  for (const action of ['pause', 'stop']) {
    try { ms.setActionHandler(action, stopFromNotification); } catch { /* action not supported */ }
  }
  try { ms.setActionHandler('play', () => updateKeeper()); } catch { /* not supported */ }
  keeper.audio = a;
  return a;
}
function updateKeeper() {
  if (!isTouchDevice || !('mediaSession' in navigator)) return;
  const want = bgRun && toysActive();
  if (want && !keeper.blocked) {
    const a = keeperAudio();
    const n = [...toys.values()].filter((t) => t.connected && toyRunning(t)).length;
    const artist = n ? `${n} toy${n === 1 ? '' : 's'} running · Pause = STOP ALL` : 'Running · Pause = STOP ALL';
    if (navigator.mediaSession.metadata?.artist !== artist) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'ToyDeck', artist, artwork: [{ src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
      });
    }
    if (a.paused) {
      keeper.wantPaused = false;
      a.play().then(() => { navigator.mediaSession.playbackState = 'playing'; }).catch(() => {});
    }
  } else if (keeper.audio && !keeper.audio.paused) {
    keeper.wantPaused = true;
    keeper.audio.pause();
    navigator.mediaSession.playbackState = 'none';
  }
}
setInterval(updateKeeper, 1000);

function drawPreview(toy) {
  const c = toy.ui.preview;
  const ctx = c.getContext('2d');
  const p = playing(toy, 'card', toy.patternId);   // Shuffle: the pattern it's on now
  toy.ui.previewOf = p.id;
  const len = patternLength(p);
  const tracks = p.tracks ?? [p.steps];
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#1f6feb';
  ctx.clearRect(0, 0, c.width, c.height);
  // Long recordings: draw at most one bar per pixel column.
  const cols = Math.min(Math.max(len, 2), c.width);
  const w = c.width / cols;
  tracks.forEach((track, t) => {
    ctx.fillStyle = accent;
    ctx.globalAlpha = t === 0 ? 1 : 0.45;
    for (let x = 0; x < cols; x++) {
      const i = Math.floor((x * len) / cols);
      const v = track[i % track.length];
      const h = Math.max(2, v * (c.height - 4));
      ctx.fillRect(x * w + (cols > 150 ? 0 : 1), c.height - h, Math.max(1, w - (cols > 150 ? 0 : 2)), h);
    }
  });
  ctx.globalAlpha = 1;
}

// Saved patterns and recordings are listed A–Z ("Pattern 2" before "Pattern 10"); built-ins keep their order.
const byName = (list) => [...list].sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base', numeric: true }));
function fillPatternSelect(sel, toy = null) {
  const own = toy ? byName(recordings.filter((r) => r.toyKey === toy.key)) : [];
  const groups = [
    ['Built-in', BUILTIN.filter((p) => p.id !== '__try' || !toy || toy.patternId === '__try')],
    ['My patterns', byName(customPatterns)],
    [toy ? `Recorded on ${shownName(toy)}` : '', own],
  ];
  sel.replaceChildren(...groups.filter(([, list]) => list.length).map(([label, list]) => {
    const g = document.createElement('optgroup');
    g.label = label;
    g.append(...list.map((p) => new Option(p.recorded ? `● ${p.name}` : p.builtin ? p.name : `★ ${p.name}`, p.id)));
    return g;
  }));
  const valid = toy ? patternsFor(toy) : sharedPatterns();
  const want = toy ? toy.patternId : sel.dataset.value || 'wave';
  if (!toy) sel.prepend(new Option('Manual (no pattern)', '__manual'));   // Pattern for all: back to sliders
  sel.value = !toy && want === '__manual' ? want : valid.some((p) => p.id === want) ? want : BUILTIN[0].id;
  if (toy) toy.patternId = sel.value;
}
// Rename shows for your own patterns and recordings; Delete only for recordings (drawn patterns are deleted in Edit patterns).
function refreshPatternButtons(toy) {
  const p = findPattern(toy.patternId);
  toy.ui.pdelete.hidden = !p.recorded;
  toy.ui.pcopy.hidden = !p.recorded;
  if (!p.recorded) toy.ui.pcopyRow.hidden = true;
  toy.ui.prename.hidden = !!p.builtin;
  if (p.builtin) toy.ui.prenameRow.hidden = true;
}
// Shuffle on a toy card: say what's playing and redraw the preview when it moves on.
setInterval(() => {
  for (const toy of toys.values()) {
    if (!toy.ui) continue;
    const on = toy.mode === 'pattern' && findPattern(toy.patternId).shuffle;
    toy.ui.shuffleNow.hidden = !on;
    if (!on) continue;
    const t = shuffleText(toy, 'card');
    if (toy.ui.shuffleNow.textContent !== t) toy.ui.shuffleNow.textContent = t;
    if (toy.ui.previewOf !== shuffleState(toy, 'card').id) drawPreview(toy);
  }
}, 250);
// A pattern deleted (here, or on the other device) while a toy or group section plays it: stop that toy or group.
// Otherwise it would fall back to Steady, which is constant power at the pattern's strength.
function stopOrphanedPatterns() {
  const gone = (id) => id !== '__try' && findPattern(id).id !== id;
  for (const toy of toys.values()) {
    if (toy.mode !== 'pattern' || !gone(toy.patternId)) continue;
    toy.patternId = 'wave';
    if (toy.running && !groupOf(toy)) { setRunning(toy, false); say(`${shownName(toy)}'s pattern was deleted, so it stopped.`, true); }
  }
  for (const g of toyGroups) {
    const types = Object.keys(g.sections ?? {}).filter((t) => g.sections[t].mode === 'pattern' && gone(g.sections[t].patternId));
    if (!types.length) continue;
    for (const t of types) g.sections[t] = { ...g.sections[t], patternId: 'wave' };
    const run = groupRun(g);
    if (run.running) { run.running = false; say(`A pattern ${g.name} was playing was deleted, so the group stopped.`, true); }
    run.sig = '';
  }
}
function refreshPatternSelects() {
  stopOrphanedPatterns();
  fillPatternSelect($('#all-pattern'));
  for (const g of toyGroups) {   // group sections list the shared patterns too: rebuild them on the next refresh
    const run = tgRun.get(g.id);
    if (run?.ui) { run.sig = ''; fillPatternSelect(run.ui.allSel); run.ui.allSel.options[0].text = 'Manual (slider)'; }
  }
  for (const toy of toys.values()) {
    if (!toy.ui) continue;
    fillPatternSelect(toy.ui.patternSel, toy);
    refreshPatternButtons(toy);
    drawPreview(toy);
  }
}

// ---------- master controls ----------
const master = $('#master');
master.addEventListener('input', () => {
  masterLevel = master.value / 100;
  $('#master-out').value = `${master.value}%`;
  refreshMasterTag();
});

// "All toys" panel minimizes like a toy card (starts minimized). STOP ALL is outside it, so it's always showing.
const masterCard = $('.master');
const masterToggle = $('#master-toggle');
function setMasterCollapsed(collapsed) {
  masterCard.classList.toggle('collapsed', collapsed);
  $('#master-body').hidden = collapsed;
  masterToggle.setAttribute('aria-expanded', String(!collapsed));
  masterToggle.title = collapsed ? 'Open the controls for all toys' : 'Minimize';
  $('#master-hint').textContent = collapsed ? 'Tap to open controls' : '';
  refreshMasterTag();
}
// While minimized, show the master level if it's turned down, so weaker toys aren't a mystery.
function refreshMasterTag() {
  const tag = $('#master-tag');
  if (!panelOn) {   // always say so: the panel isn't doing anything
    tag.textContent = 'Panel off';
    tag.hidden = false;
    return;
  }
  tag.textContent = `Master ${master.value}%`;
  tag.hidden = !masterCard.classList.contains('collapsed') || +master.value === 100;
}
masterToggle.addEventListener('click', () => setMasterCollapsed(!masterCard.classList.contains('collapsed')));
setMasterCollapsed(true);

// ---------- functions across all toys ("Turn on by function" in the All toys panel) ----------
// Only connected toys are ever changed, so nothing starts by surprise when a toy connects later.
// Which panel row a motor belongs to: its type plus its number among the toy's motors of that type.
function slotKey(toy, m) {
  const type = toy.motorTypes[m];
  let n = 0;
  for (let i = 0; i <= m; i++) if (toy.motorTypes[i] === type) n++;
  return `${type}${n}`;
}
function motorsOfFn(toy, fn) {
  return Array.from({ length: toy.motors }, (_, m) => m).filter((m) => slotKey(toy, m) === fn);
}
function motorsOfType(toy, type) {
  return Array.from({ length: toy.motors }, (_, m) => m).filter((m) => toy.motorTypes[m] === type);
}
function liveToys() { return [...toys.values()].filter((t) => t.connected); }
// Connected toys that aren't in a group: the panel's motor rows only change these.
function freeToys() { return liveToys().filter((t) => !groupOf(t)); }
function typeActive(toy, type) {
  const ms = motorsOfFn(toy, type);
  if (!toy.connected || !toy.running || !ms.length) return false;
  if (toy.mode === 'pattern') return ms.some((m) => toy.patMotors[m]);
  return ms.some((m) => toy.enabled[toy.linked ? 0 : m] && effectiveLevel(toy, m) > 0);
}
// A linked toy needs separate sliders to run only some of its motors.
function separateIfMixed(toy, ms) {
  if (!toy.linked || ms.length >= toy.motors) return;
  toy.linked = false;
  if (toy.ui) toy.ui.link.checked = false;
}
function refreshToyCard(toy) {
  saveToySettings(toy);
  if (toy.ui) syncToyUI(toy);
}

function groupMotorsOn(type) {
  if (!panelOn) return;
  for (const toy of freeToys()) {
    const ms = motorsOfFn(toy, type);
    if (!ms.length) continue;
    if (toy.rec) finishRecording(toy);
    const wasRunning = toy.running && toy.mode === 'manual';
    if (toy.mode !== 'manual') { toy.mode = 'manual'; toy.phase = 0; }   // the panel drives the sliders
    separateIfMixed(toy, ms);
    for (let m = 0; m < toy.motors; m++) {
      const i = toy.linked ? 0 : m;
      if (ms.includes(m)) {   // this row's motor(s)
        toy.enabled[i] = true;
        // Override off = the toy's own slider; give it a starting level if it's at 0.
        if (!overrideOn && toy.levels[i] === 0) toy.levels[i] = limitLevel(toy, i, groupLevel(type));
      } else if (!wasRunning) toy.enabled[i] = false;   // a stopped toy starts with only this function
    }
    if (toy.linked) { toy.enabled.fill(true); toy.levels.fill(toy.levels[0]); }
    toy.running = true;
    refreshToyCard(toy);
  }
}
function groupMotorsOff(type) {
  if (!panelOn) return;
  for (const toy of freeToys()) {
    const ms = motorsOfFn(toy, type);
    if (!ms.length || !toy.running) continue;
    if (toy.mode === 'pattern') {   // drop that function's motors from the pattern; stop if none are left
      ms.forEach((m) => { toy.patMotors[m] = false; });
      if (!patternMotors(toy).length) setRunning(toy, false);
      refreshToyCard(toy);
      continue;
    }
    separateIfMixed(toy, ms);
    if (toy.linked) toy.enabled.fill(false); else ms.forEach((m) => { toy.enabled[m] = false; });
    if (!toy.enabled.slice(0, toy.motors).some(Boolean)) toy.running = false;
    refreshToyCard(toy);
  }
}
// Panel slider (Override on): sets that motor type's level on every toy, over the toys' own sliders.
function groupMotorsLevel(type, level) {
  if (!panelOn) return;
  groupLevels[type] = level;
  const active = freeToys().some((t) => typeActive(t, type) && t.mode === 'manual');
  if (!active && level > 0) groupMotorsOn(type);   // moving the slider switches it on, like a toy's slider
  for (const toy of toys.values()) if (toy.ui && motorsOfFn(toy, type).length) renderSliders(toy);
}
function setOverride(on) {
  overrideOn = on;
  store.set('toydeck.overrideOn', on);
  for (const toy of toys.values()) if (toy.ui) renderSliders(toy);
  refreshGroups();
}
$('#override-all').addEventListener('click', () => setOverride(!overrideOn));

// Panel On/Off. Off leaves every toy running exactly as it is, on its own settings; STOP ALL is unaffected.
function setPanelOn(on) {
  panelOn = on;
  store.set('toydeck.panelOn', on);
  const btn = $('#panel-power');
  btn.textContent = on ? 'On' : 'Off';
  btn.setAttribute('aria-pressed', String(on));
  btn.setAttribute('aria-label', `All toys panel ${on ? 'on' : 'off'}`);
  masterCard.classList.toggle('panel-off', !on);
  $('#panel-off-note').hidden = on;
  for (const id of ['#master', '#all-pattern', '#apply-all', '#sync-all']) $(id).disabled = !on;
  for (const toy of toys.values()) if (toy.ui) renderSliders(toy);
  refreshMasterTag();
  refreshGroups();
}
$('#panel-power').addEventListener('click', () => setPanelOn(!panelOn));

// Rows: one per function that at least one saved toy has. Rebuilt only when that list changes.
function groupFunctions() {
  const all = [...toys.values()];
  const fns = [];
  for (const type of Object.keys(MOTOR_TYPES)) {
    const most = Math.max(0, ...all.map((t) => motorsOfType(t, type).length));
    for (let n = 1; n <= most; n++) fns.push(`${type}${n}`);
  }
  if (all.some((t) => t.hasHeat)) fns.push('heat');
  const suck = Math.max(0, ...all.filter((t) => t.hasSuck).map((t) => t.suckLevels));
  if (suck) fns.push(`suck${suck}`);
  for (const k of Object.keys(EXTRAS)) if (all.some((t) => t.hasExtra[k])) fns.push(k);
  return fns;
}
function hasFunction(toy, fn) {
  if (isMotorFn(fn)) return motorsOfFn(toy, fn).length > 0;
  if (fn === 'heat') return toy.hasHeat;
  if (fn in EXTRAS) return toy.hasExtra[fn];
  return toy.hasSuck;
}
function functionOn(toy, fn) {
  if (isMotorFn(fn)) return typeActive(toy, fn);
  if (fn === 'heat') return toy.heat;
  if (fn in EXTRAS) return toy.extraOn[fn];
  return toy.suck > 0;
}
function renderGroups() {
  const box = document.getElementById('group-rows');
  if (!box) return;
  const fns = groupFunctions();
  const sig = fns.join(',');
  if (sig !== groupSig) {
    groupSig = sig;
    $('#groups').hidden = !fns.length;
    box.replaceChildren(...fns.map((fn) => buildGroupRow(fn, fns)));
  }
  refreshGroups();
}
function onOffButton(label) {
  return `<button type="button" class="motor-toggle group-toggle" aria-label="${label} on all toys, on or off">Off</button>`;
}
function buildGroupRow(fn, fns) {
  const row = document.createElement('div');
  row.dataset.fn = fn;
  let name = fn === 'heat' ? 'Heat' : fn in EXTRAS ? EXTRAS[fn].label : 'Suction levels';
  if (isMotorFn(fn)) {
    const [, type, n] = fn.match(MOTOR_FN);
    name = fns.includes(`${type}2`) ? `${MOTOR_TYPES[type]} ${n}` : MOTOR_TYPES[type];   // "Vibe 1", or just "Thrust"
  }
  const head = `<span class="group-name">${name} <small class="group-count muted"></small></span>`;
  if (isMotorFn(fn)) {
    row.className = `motor-row group-row group-motor type-${fn.match(MOTOR_FN)[1]}`;
    const pct = Math.round(groupLevel(fn) * 100);
    row.innerHTML = `<label class="slider-label"><span>${head}<output>${pct}%</output></span>
      <input type="range" min="0" max="100" value="${pct}" aria-label="${name} level on all toys">
      <small class="group-own muted">Each toy uses its own ${name} slider (Override is off)</small></label>
      ${onOffButton(name)}`;
    const input = $('input', row);
    input.addEventListener('input', () => { $('output', row).value = `${input.value}%`; groupMotorsLevel(fn, input.value / 100); });
    $('.group-toggle', row).addEventListener('click', () => {
      if (freeToys().some((t) => typeActive(t, fn))) groupMotorsOff(fn); else groupMotorsOn(fn);
      refreshGroups();
    });
  } else if (fn.startsWith('suck')) {
    const max = +fn.slice(4);
    row.className = 'feature group-row';
    row.innerHTML = `${head}<div class="levels" role="group" aria-label="Suction level on all toys"></div>`;
    $('.levels', row).append(...Array.from({ length: max + 1 }, (_, level) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.level = String(level);
      b.textContent = level === 0 ? 'Off' : String(level);
      b.addEventListener('click', () => {
        if (!panelOn) return;
        for (const toy of liveToys()) if (toy.hasSuck) setSuction(toy, Math.min(level, toy.suckLevels));
        refreshGroups();
      });
      return b;
    }));
  } else {   // heat and the on/off extras
    row.className = 'feature group-row';
    row.innerHTML = `${head}${onOffButton(name)}`;
    $('.group-toggle', row).addEventListener('click', () => {
      if (!panelOn) return;
      const on = !liveToys().some((t) => hasFunction(t, fn) && functionOn(t, fn));
      for (const toy of liveToys()) {
        if (!hasFunction(toy, fn)) continue;
        if (fn === 'heat') setHeat(toy, on); else setExtra(toy, fn, on);
      }
      refreshGroups();
    });
  }
  return row;
}
// Cheap: called every 250 ms so the buttons always match what the toys are doing.
function refreshGroups() {
  const box = document.getElementById('group-rows');
  if (!box || $('#groups').hidden) return;
  const ov = $('#override-all');
  ov.setAttribute('aria-pressed', String(overrideOn));
  ov.disabled = !panelOn;
  const live = liveToys();
  for (const row of box.children) {
    const fn = row.dataset.fn;
    const have = live.filter((t) => hasFunction(t, fn) && !(isMotorFn(fn) && groupOf(t)));   // grouped toys' motors belong to their group
    const count = $('.group-count', row);
    const grouped = !have.length && live.some((t) => hasFunction(t, fn) && groupOf(t));
    const text = have.length ? `· ${have.length} toy${have.length > 1 ? 's' : ''}` : grouped ? '· all in groups' : '· none connected';
    if (count.textContent !== text) count.textContent = text;
    row.querySelectorAll('.group-toggle, .levels button, input').forEach((c) => { c.disabled = !have.length || !panelOn; });
    if (isMotorFn(fn)) row.classList.toggle('own-levels', !overrideOn);   // Override off: hide the panel slider
    const toggle = $('.group-toggle', row);
    if (toggle) {
      const on = have.some((t) => functionOn(t, fn));
      if (toggle.getAttribute('aria-pressed') !== String(on)) {
        toggle.textContent = on ? 'On' : 'Off';
        toggle.setAttribute('aria-pressed', String(on));
        row.classList.toggle('off', !on);
      }
    } else {
      const levels = new Set(have.map((t) => t.suck));
      const current = levels.size === 1 ? [...levels][0] : -1;   // mixed levels: nothing highlighted
      row.querySelectorAll('[data-level]').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.level === current)));
    }
  }
}
setInterval(refreshGroups, 250);
renderGroups();
setPanelOn(panelOn);   // apply the remembered On/Off
$('#stop-all').addEventListener('click', stopAll);
function refreshApplyAllLabel() {
  $('#apply-all').textContent = $('#all-pattern').value === '__manual' ? 'Set all to Manual' : 'Play on all';
}
$('#all-pattern').addEventListener('change', (e) => { e.target.dataset.value = e.target.value; refreshApplyAllLabel(); });
$('#apply-all').addEventListener('click', () => {
  if (!panelOn) return;
  const id = $('#all-pattern').value;
  if (id === '__manual') {   // every toy back to its sliders, stopped (like switching mode on a card)
    for (const toy of toys.values()) {
      if (toy.motors === 0 || toy.mode === 'manual' || groupOf(toy)) continue;
      if (toy.rec) finishRecording(toy);
      toy.mode = 'manual'; toy.phase = 0; toy.running = false; syncToyUI(toy);
    }
    say('All toys are on Manual. Turn things on with the buttons above, or Start on each toy.');
    return;
  }
  const shared = { id: pickShuffle(), ms: 0 };   // Shuffle: every toy plays the same pick and moves on together
  for (const toy of toys.values()) {
    if (toy.motors === 0 || groupOf(toy)) continue;   // a group plays its own sections
    if (toy.rec) finishRecording(toy);
    toy.mode = 'pattern'; toy.patternId = id; toy.phase = 0; toy.running = true;
    toy.shuf = { card: shared };
    syncToyUI(toy);
  }
  say(`Playing “${findPattern(id).name}” on all toys${toyGroups.some((g) => g.members.length) ? ' (not on toys in a group)' : ''}.`);
});
$('#sync-all').addEventListener('click', () => {
  if (!panelOn) return;
  let shared = null;   // toys on Shuffle join one shuffle, restarted
  for (const toy of toys.values()) {
    toy.phase = 0;
    if (toy.mode !== 'pattern' || !findPattern(toy.patternId).shuffle || groupOf(toy)) continue;
    shared ??= { ...shuffleState(toy, 'card'), ms: 0 };
    toy.shuf = { card: shared };
  }
  for (const g of toyGroups) groupRun(g).phase = {};
  say('Patterns synced.');
});
$('#connect-all').addEventListener('click', async () => {
  const waiting = [...toys.values()].filter((t) => !t.connected);
  const withDevice = waiting.filter((t) => t.device);
  await Promise.all(withDevice.map((t) => { t.manualStop = false; return connectToy(t, { quiet: true }); }));
  const still = waiting.filter((t) => !t.connected);
  if (still.length) say(`Tap Connect on: ${still.map(shownName).join(', ')}. Make sure they're switched on.`, true);
});
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !e.target.closest('input:not([type="range"]), select, textarea, button, dialog')) {
    e.preventDefault();
    stopAll();
  }
});
$('#all-pattern').dataset.value = 'wave';
fillPatternSelect($('#all-pattern'));

// ---------- groups: toys tied together ----------
// One section per kind of motor among the members. Manual = a level slider (full range: [ ] limits are card-only);
// a pattern = that pattern at a strength and speed. Patterns here are the shared ones (built-in and drawn); a
// recording belongs to one toy, so it isn't offered. Master level still applies; STOP ALL stops groups too.
const SECTION_DEFAULT = { on: true, mode: 'manual', level: 0.3, patternId: 'wave', strength: 1, speed: 1 };
function groupOf(toy) { return toyGroups.find((g) => g.members.includes(toy.key)) ?? null; }
function groupRun(g) {
  let r = tgRun.get(g.id);
  if (!r) { r = { running: false, phase: {}, collapsed: true, ui: null, sig: '' }; tgRun.set(g.id, r); }
  return r;
}
function toyRunning(toy) { const g = groupOf(toy); return g ? groupRun(g).running : toy.running; }
function saveGroups() { store.set('toydeck.groups', toyGroups); }
function section(g, type) { return { ...SECTION_DEFAULT, ...(g.sections?.[type] ?? {}) }; }
function setSection(g, type, changes, save = true) {
  g.sections = { ...g.sections, [type]: { ...section(g, type), ...changes } };
  if (save) saveGroups();
}
// Motor kinds the members have, in the usual order (Vibe, Thrust, Wiggle, Flipper, Suction).
function groupTypes(g) {
  const have = new Set();
  for (const key of g.members) {
    const t = toys.get(key);
    if (t) for (let m = 0; m < t.motors; m++) have.add(t.motorTypes[m]);
  }
  return Object.keys(MOTOR_TYPES).filter((k) => have.has(k));
}
function sectionLevel(g, type) {
  const run = groupRun(g);
  const s = section(g, type);
  if (!run.running || !s.on) return 0;
  if (s.mode === 'manual') return s.level;
  return patternValue(playing(run, 'mix', s.patternId), 0, Math.floor(run.phase[type] ?? 0)) * s.strength;
}
// Sections on Shuffle play one shared pick and move on together.
const shuffleSections = (g) => groupTypes(g).filter((type) => {
  const s = section(g, type);
  return s.on && s.mode === 'pattern' && findPattern(s.patternId).shuffle;
});
function groupMotorLevels(toy, g) {
  return Array.from({ length: toy.motors }, (_, m) => {
    const type = toy.motorTypes[m];
    const v = sectionLevel(g, type);
    return v;   // full range: the [ ] limits are only for the toy card's own sliders
  });
}
function advanceGroups(dt) {
  for (const g of toyGroups) {
    const run = groupRun(g);
    if (!run.running) continue;
    const mixing = shuffleSections(g);
    if (mixing.length && stepShuffle(shuffleState(run, 'mix'), dt)) for (const type of mixing) run.phase[type] = 0;
    for (const type of groupTypes(g)) {
      const s = section(g, type);
      if (!s.on || s.mode !== 'pattern') continue;
      const p = playing(run, 'mix', s.patternId);
      run.phase[type] = ((run.phase[type] ?? 0) + (dt * s.speed) / p.stepMs) % patternLength(p);
    }
  }
}

function setGroupRunning(g, on) {
  const run = groupRun(g);
  run.running = on;
  if (on) {
    keeper.blocked = false;   // a tap on Start may bring the phone notification back
    updateKeeper();
    const members = g.members.map((k) => toys.get(k)).filter(Boolean);
    if (!members.length) say(`Add toys to ${g.name} first.`);
    else if (!members.some((t) => t.connected)) say(`None of ${g.name}'s toys is connected yet. They join in as they connect.`);
  }
  for (const k of g.members) { const t = toys.get(k); if (t) refreshRunUI(t); }
  refreshGroupCards();
}
// One group at a time: joining a group takes the toy out of any other. Joining or leaving stops the toy itself.
function setMember(g, toy, on) {
  if (toy.rec) finishRecording(toy);
  toy.running = false;
  for (const other of toyGroups) {
    if (other.members.includes(toy.key) && (other !== g || !on)) other.members = other.members.filter((k) => k !== toy.key);
  }
  if (on && !g.members.includes(toy.key)) g.members = [...g.members, toy.key];   // a new list, never push: see syncOnce
  saveGroups();
  for (const t of toys.values()) if (t.ui) syncToyUI(t);
  refreshGroupCards();
  renderGroups();
}
function addGroup() {
  let n = toyGroups.length + 1;
  while (toyGroups.some((g) => g.name === `Group ${n}`)) n++;
  const g = { id: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name: `Group ${n}`, members: [], sections: {} };
  toyGroups.push(g);
  groupRun(g).collapsed = false;   // a new group opens, ready for toys
  saveGroups();
  renderGroupCards();
  groupRun(g).ui?.el.scrollIntoView({ block: 'nearest' });
}
function deleteGroup(g) {
  groupRun(g).running = false;
  toyGroups = toyGroups.filter((x) => x !== g);
  tgRun.delete(g.id);
  saveGroups();
  for (const t of toys.values()) if (t.ui) syncToyUI(t);
  renderGroupCards();
  renderGroups();
  say(`Deleted ${g.name}. Its toys are on their own again (stopped).`);
}

function fillSectionSelect(sel, s) {
  sel.dataset.value = s.mode === 'manual' ? '__manual' : s.patternId;
  fillPatternSelect(sel);
  sel.options[0].text = 'Manual (slider)';
}
function buildGroupCard(g) {
  const run = groupRun(g);
  const el = document.createElement('article');
  el.className = 'card tgroup';
  el.innerHTML = `
    <div class="toy-top">
      <button type="button" class="toy-head tg-head" aria-expanded="true">
        <span class="tg-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg></span>
        <span class="toy-title">
          <span class="toy-name"></span>
          <span class="toy-status"><span class="badge tg-count"></span><span class="running" hidden>Running</span></span>
          <span class="toy-hint"></span>
        </span>
        <span class="chev" aria-hidden="true"></span>
      </button>
      <button type="button" class="run tg-run" aria-pressed="false">Start</button>
    </div>
    <div class="toy-body">
      <div class="tg-members-box">
        <span class="tg-label">Toys in this group</span>
        <div class="tg-members" role="group" aria-label="Toys in this group"></div>
        <p class="hint">Tap a toy to tie it in or take it out. A toy is in one group at a time, and the group drives its motors.</p>
      </div>
      <div class="row wrap tg-all">
        <label class="inline">All sections <select class="tg-all-pattern"></select></label>
        <button type="button" class="tg-apply" title="Put every section on this">Set all</button>
        <button type="button" class="tg-sync" title="Restart every section's pattern together">Sync</button>
      </div>
      <div class="tg-sections"></div>
      <div class="row wrap tg-foot">
        <button type="button" class="ghost tg-rename">Rename</button>
        <button type="button" class="ghost tg-delete">Delete group</button>
      </div>
      <div class="prename-row row wrap" hidden>
        <label class="inline">New name <input class="tg-rename-input" maxlength="30"></label>
        <button type="button" class="primary tg-rename-save">Save</button>
        <button type="button" class="ghost tg-rename-cancel">Cancel</button>
      </div>
    </div>`;
  const ui = {
    el, head: $('.tg-head', el), body: $('.toy-body', el), name: $('.toy-name', el), count: $('.tg-count', el),
    running: $('.running', el), hint: $('.toy-hint', el), run: $('.tg-run', el), members: $('.tg-members', el),
    all: $('.tg-all', el), allSel: $('.tg-all-pattern', el), sections: $('.tg-sections', el),
    renameRow: $('.prename-row', el), renameInput: $('.tg-rename-input', el),
  };
  run.ui = ui;
  run.sig = '';
  ui.name.textContent = g.name;
  ui.head.addEventListener('click', () => setGroupCollapsed(g, !run.collapsed));
  ui.run.addEventListener('click', () => setGroupRunning(g, !run.running));
  ui.allSel.dataset.value = 'wave';
  fillPatternSelect(ui.allSel);
  ui.allSel.options[0].text = 'Manual (slider)';
  ui.allSel.addEventListener('change', () => { ui.allSel.dataset.value = ui.allSel.value; });
  $('.tg-apply', el).addEventListener('click', () => {
    const id = ui.allSel.value;
    for (const type of groupTypes(g)) setSection(g, type, id === '__manual' ? { mode: 'manual' } : { mode: 'pattern', patternId: id }, false);
    run.phase = {};
    saveGroups();
    renderSections(g);
    say(id === '__manual' ? `${g.name}: every section on its slider.` : `${g.name}: every section playing “${findPattern(id).name}”.`);
  });
  $('.tg-sync', el).addEventListener('click', () => { run.phase = {}; say(`${g.name}: patterns synced.`); });
  const closeRename = () => { ui.renameRow.hidden = true; };
  const doRename = () => {
    const name = ui.renameInput.value.trim();
    if (!name) { ui.renameInput.focus(); return; }
    g.name = name;
    saveGroups();
    ui.name.textContent = name;
    closeRename();
    for (const t of toys.values()) if (t.ui) syncToyUI(t);
    run.sig = '';
    refreshGroupCards();
  };
  $('.tg-rename', el).addEventListener('click', () => {
    ui.renameRow.hidden = false;
    ui.renameInput.value = g.name;
    ui.renameInput.focus();
    ui.renameInput.select();
  });
  $('.tg-rename-save', el).addEventListener('click', doRename);
  $('.tg-rename-cancel', el).addEventListener('click', closeRename);
  ui.renameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doRename(); }
    if (e.key === 'Escape') closeRename();
  });
  const del = $('.tg-delete', el);
  del.addEventListener('click', () => confirmTap(del, 'Tap again to delete', () => deleteGroup(g)));
  setGroupCollapsed(g, run.collapsed);
  return el;
}
function setGroupCollapsed(g, collapsed) {
  const run = groupRun(g);
  run.collapsed = collapsed;
  const { ui } = run;
  if (!ui) return;
  ui.el.classList.toggle('collapsed', collapsed);
  ui.body.hidden = collapsed;
  ui.head.setAttribute('aria-expanded', String(!collapsed));
  ui.head.title = collapsed ? `Open ${g.name}` : `Minimize ${g.name}`;
  ui.hint.textContent = collapsed ? 'Tap to open controls' : '';
}
function renderMembers(g) {
  const { ui } = groupRun(g);
  const all = byName([...toys.values()].map((t) => ({ toy: t, name: shownName(t) }))).map((x) => x.toy);
  ui.members.replaceChildren(...all.map((t) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tg-member';
    const other = groupOf(t);
    b.setAttribute('aria-pressed', String(other === g));
    b.textContent = shownName(t);
    if (other && other !== g) {
      const note = document.createElement('small');
      note.textContent = ` · in ${other.name}`;
      b.append(note);
    }
    b.title = other === g ? `Take ${shownName(t)} out of ${g.name}` : `Tie ${shownName(t)} into ${g.name}`;
    b.addEventListener('click', () => {
      const join = groupOf(t) !== g;
      setMember(g, t, join);
      say(join ? `${shownName(t)} is in ${g.name}${other && other !== g ? ` (moved from ${other.name})` : ''}.` : `${shownName(t)} left ${g.name} (stopped).`);
    });
    return b;
  }));
  if (!all.length) ui.members.innerHTML = '<span class="muted">Add a toy first.</span>';
}
function renderSections(g) {
  const { ui } = groupRun(g);
  const types = groupTypes(g);
  ui.all.hidden = types.length < 2;
  if (!types.length) {
    ui.sections.innerHTML = '<p class="hint">Tie in some toys: you get a section for each kind of motor they have (Vibe, Thrust, Wiggle…).</p>';
    return;
  }
  ui.sections.replaceChildren(...types.map((type) => buildSection(g, type)));
}
function buildSection(g, type) {
  const s = section(g, type);
  const name = MOTOR_TYPES[type];
  const row = document.createElement('div');
  row.className = `tg-section type-${type}`;
  row.dataset.type = type;
  const pct = (v) => `${Math.round(v * 100)}%`;
  row.innerHTML = `
    <div class="tg-sec-head">
      <span class="tg-sec-name">${name} <small class="muted tg-sec-count"></small></span>
      <select class="tg-sec-pattern" aria-label="${name}: Manual or a pattern"></select>
      <button type="button" class="motor-toggle tg-sec-on" aria-label="${name} on or off"></button>
    </div>
    <small class="muted shuffle-now" hidden></small>
    <label class="slider-label tg-level"><span>Level <output>${pct(s.level)}</output></span>
      <input type="range" min="0" max="100" value="${Math.round(s.level * 100)}" aria-label="${name} level"></label>
    <div class="tg-pat-sliders">
      <label class="slider-label"><span>Strength <output class="tg-str-out">${pct(s.strength)}</output></span>
        <input class="tg-str" type="range" min="0" max="100" value="${Math.round(s.strength * 100)}" aria-label="${name} strength"></label>
      <label class="slider-label"><span>Speed <output class="tg-spd-out">${s.speed.toFixed(1)}×</output></span>
        <input class="tg-spd" type="range" min="25" max="300" value="${Math.round(s.speed * 100)}" aria-label="${name} speed"></label>
    </div>`;
  const sel = $('.tg-sec-pattern', row);
  fillSectionSelect(sel, s);
  const onBtn = $('.tg-sec-on', row);
  const show = () => {
    const cur = section(g, type);
    row.classList.toggle('off', !cur.on);
    onBtn.textContent = cur.on ? 'On' : 'Off';
    onBtn.setAttribute('aria-pressed', String(cur.on));
    $('.tg-level', row).hidden = cur.mode !== 'manual';
    $('.tg-pat-sliders', row).hidden = cur.mode !== 'pattern';
  };
  sel.addEventListener('change', () => {
    setSection(g, type, sel.value === '__manual' ? { mode: 'manual' } : { mode: 'pattern', patternId: sel.value });
    groupRun(g).phase[type] = 0;
    show();
  });
  onBtn.addEventListener('click', () => { setSection(g, type, { on: !section(g, type).on }); show(); });
  // Sliders change the group at once; the setting is saved (and synced) when you let go.
  const slider = (input, out, key, toValue, fmt) => {
    input.addEventListener('input', () => { setSection(g, type, { [key]: toValue(+input.value) }, false); out.value = fmt(toValue(+input.value)); });
    input.addEventListener('change', () => saveGroups());
  };
  slider($('.tg-level input', row), $('.tg-level output', row), 'level', (v) => v / 100, pct);
  slider($('.tg-str', row), $('.tg-str-out', row), 'strength', (v) => v / 100, pct);
  slider($('.tg-spd', row), $('.tg-spd-out', row), 'speed', (v) => v / 100, (v) => `${v.toFixed(1)}×`);
  show();
  return row;
}
// Rebuild every group card (groups added, deleted or synced in).
function renderGroupCards() {
  const box = $('#tgroups');
  box.replaceChildren(...toyGroups.map(buildGroupCard));
  refreshGroupCards();
}
// Cheap; also runs every 250 ms. Rebuilds a card's toy buttons and sections only when something they show changed.
function refreshGroupCards() {
  const area = $('#tgroups-area');
  area.hidden = toys.size === 0 && !toyGroups.length;
  $('#tg-empty').hidden = toyGroups.length > 0;
  for (const g of toyGroups) {
    const run = groupRun(g);
    const { ui } = run;
    if (!ui) continue;
    const sig = stable([g.name, g.members, groupTypes(g), [...toys.values()].map((t) => [t.key, shownName(t), groupOf(t)?.id])]);
    if (sig !== run.sig) {
      run.sig = sig;
      ui.name.textContent = g.name;
      renderMembers(g);
      renderSections(g);
    }
    const members = g.members.map((k) => toys.get(k)).filter(Boolean);
    const live = members.filter((t) => t.connected).length;
    const count = members.length ? `${members.length} toy${members.length > 1 ? 's' : ''} · ${live} connected` : 'No toys yet';
    if (ui.count.textContent !== count) ui.count.textContent = count;
    ui.count.className = `badge tg-count ${live ? 'on' : ''}`;
    ui.running.hidden = !run.running;
    ui.run.textContent = run.running ? 'Stop' : 'Start';
    ui.run.setAttribute('aria-pressed', String(run.running));
    for (const row of ui.sections.querySelectorAll('.tg-section')) {
      const type = row.dataset.type;
      let motors = 0;
      for (const t of members) for (let m = 0; m < t.motors; m++) if (t.motorTypes[m] === type) motors++;
      const text = `· ${motors} motor${motors === 1 ? '' : 's'}`;
      const c = $('.tg-sec-count', row);
      if (c.textContent !== text) c.textContent = text;
      const now = $('.shuffle-now', row);
      const s = section(g, type);
      now.hidden = !(s.mode === 'pattern' && findPattern(s.patternId).shuffle);
      if (!now.hidden) {
        const t = shuffleText(run, 'mix');
        if (now.textContent !== t) now.textContent = t;
      }
    }
  }
}
$('#add-group').addEventListener('click', addGroup);

// ---------- backup / restore (move settings between PC and phone) ----------
$('#backup').addEventListener('click', () => {
  const data = { app: 'ToyDeck', version: 1, saved: new Date().toISOString(), toys: toySettings, patterns: customPatterns, recordings, groups: toyGroups };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `toydeck-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  say('Backup saved. Open it with Restore on your other device.');
});
$('#restore').addEventListener('click', () => $('#restore-file').click());
$('#restore-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch { say("That file isn't a ToyDeck backup.", true); return; }
  if (data?.app !== 'ToyDeck') { say("That file isn't a ToyDeck backup.", true); return; }
  // Merge: backup entries win, nothing already here is deleted.
  Object.assign(toySettings, data.toys ?? {});
  const mergeById = (mine, theirs) => [...mine.filter((p) => !theirs.some((t) => t.id === p.id)), ...theirs];
  customPatterns = mergeById(customPatterns, data.patterns ?? []);
  recordings = mergeById(recordings, data.recordings ?? []);
  const restored = byId(mergeById(toyGroups, data.groups ?? []));
  oneGroupEach(restored, data.groups ?? [], new Set(Object.keys(toySettings)));   // the backup's memberships win
  toyGroups = toList(restored, toyGroups);
  const ok = store.set('toydeck.toys', toySettings) && store.set('toydeck.patterns', customPatterns) && store.set('toydeck.recordings', recordings)
    && store.set('toydeck.groups', toyGroups);
  if (!ok) { say('Not enough browser storage to restore everything.', true); return; }
  for (const [key, saved] of Object.entries(toySettings)) {
    if (toys.has(key)) {   // already here: its live settings take the backup's, or the next save writes the old ones back
      if (key in (data.toys ?? {})) applySavedSettings(toys.get(key), saved);
      continue;
    }
    const toy = makeToy(key, saved);
    toys.set(key, toy);
    buildToyCard(toy);
  }
  refreshPatternSelects();
  renderGroupCards();
  for (const toy of toys.values()) if (toy.ui) syncToyUI(toy);
  updateCount();
  const ng = (data.groups ?? []).length;
  say(`Restored ${Object.keys(data.toys ?? {}).length} toys, ${(data.patterns ?? []).length} patterns, ${(data.recordings ?? []).length} recordings${ng ? ` and ${ng} group${ng > 1 ? 's' : ''}` : ''}. Tap Connect on each toy.`, true);
});

// ---------- pattern editor (shared patterns) ----------
const dlg = $('#pattern-dialog');
const pd = {
  select: $('#pd-select'), name: $('#pd-name'), bars: $('#pd-bars'), steps: $('#pd-steps'),
  stepMs: $('#pd-step-ms'), msg: $('#pd-msg'),
};
let editing = null; // { id, name, stepMs, steps }

function openEditor() {
  fillEditorSelect();
  if (customPatterns.length) { const first = byName(customPatterns)[0]; loadIntoEditor(first); pd.select.value = first.id; }
  else newPattern();
  pd.msg.textContent = '';
  fillPlayOn();
  showLive();
  dlg.showModal();
}
function fillEditorSelect() {
  pd.select.replaceChildren(
    new Option('— new pattern —', ''),
    ...byName(customPatterns).map((p) => new Option(p.name, p.id)),
    ...BUILTIN.filter((p) => p.id !== '__try' && !p.shuffle).map((p) => new Option(`${p.name} (copy)`, `copy:${p.id}`)),
  );
}
function newPattern() {
  editing = { id: '', name: 'My pattern', stepMs: 100, steps: Array(24).fill(0.5) };
  pd.select.value = '';
  renderEditor();
}
function loadIntoEditor(p, asCopy = false) {
  editing = { id: asCopy ? '' : p.id, name: asCopy ? `${p.name} copy` : p.name, stepMs: p.stepMs, steps: [...p.steps] };
  if (editing.steps.length < 8) editing.steps = Array(8).fill(editing.steps[0]);
  renderEditor();
}
function renderEditor() {
  pd.name.value = editing.name;
  const n = editing.steps.length;
  if (![...pd.steps.options].some((o) => +o.value === n)) pd.steps.append(new Option(String(n)));
  pd.steps.value = String(n);
  if (![...pd.stepMs.options].some((o) => +o.value === editing.stepMs)) pd.stepMs.append(new Option(`${editing.stepMs} ms`, editing.stepMs));
  pd.stepMs.value = String(editing.stepMs);
  pd.bars.classList.toggle('dense', n > 96);   // long recordings: no gaps, or the bars vanish
  pd.bars.replaceChildren(...editing.steps.map((v) => {
    const d = document.createElement('div');
    d.style.blockSize = `${Math.max(1, v * 100)}%`;
    return d;
  }));
}
let lastPaint = null; // previous {i, v} while dragging, so fast swipes fill every bar in between
function setBar(i, v) {
  editing.steps[i] = v < 0.04 ? 0 : +v.toFixed(2);
  pd.bars.children[i].style.blockSize = `${Math.max(1, editing.steps[i] * 100)}%`;
}
function paintAt(e) {
  const r = pd.bars.getBoundingClientRect();
  const i = clamp(Math.floor(((e.clientX - r.left) / r.width) * editing.steps.length), 0, editing.steps.length - 1);
  const v = clamp(1 - (e.clientY - r.top - 4) / (r.height - 8), 0, 1);
  if (lastPaint && lastPaint.i !== i) {
    const dir = Math.sign(i - lastPaint.i);
    for (let j = lastPaint.i + dir; j !== i; j += dir) {
      setBar(j, lastPaint.v + ((v - lastPaint.v) * (j - lastPaint.i)) / (i - lastPaint.i));
    }
  }
  setBar(i, v);
  lastPaint = { i, v };
}
pd.bars.addEventListener('pointerdown', (e) => { pd.bars.setPointerCapture(e.pointerId); lastPaint = null; paintAt(e); });
pd.bars.addEventListener('pointerup', () => { lastPaint = null; });
pd.bars.addEventListener('pointermove', (e) => { if (pd.bars.hasPointerCapture(e.pointerId)) paintAt(e); });
pd.select.addEventListener('change', () => {
  const v = pd.select.value;
  if (!v) newPattern();
  else if (v.startsWith('copy:')) loadIntoEditor(findPattern(v.slice(5)), true);
  else loadIntoEditor(customPatterns.find((p) => p.id === v));
});
pd.steps.addEventListener('change', () => {
  const n = +pd.steps.value;
  const old = editing.steps;
  editing.steps = Array.from({ length: n }, (_, i) => old[Math.floor((i * old.length) / n)]);
  renderEditor();
});
pd.stepMs.addEventListener('change', () => { editing.stepMs = +pd.stepMs.value; });
pd.name.addEventListener('input', () => { editing.name = pd.name.value; });
$('#pd-new').addEventListener('click', newPattern);
$('#pd-clear').addEventListener('click', () => { editing.steps.fill(0); renderEditor(); });
$('#pd-save').addEventListener('click', () => {
  const name = pd.name.value.trim();
  if (!name) { pd.msg.textContent = 'Give the pattern a name first.'; pd.name.focus(); return; }
  if (!editing.id) editing.id = `c${Date.now().toString(36)}`;
  const saved = { id: editing.id, name, stepMs: editing.stepMs, steps: [...editing.steps] };
  const i = customPatterns.findIndex((p) => p.id === saved.id);
  const renamedFrom = i >= 0 && customPatterns[i].name !== name ? customPatterns[i].name : null;
  if (i >= 0) customPatterns[i] = saved; else customPatterns.push(saved);
  savePatterns();
  fillEditorSelect();
  pd.select.value = saved.id;
  pd.msg.textContent = renamedFrom ? `Renamed “${renamedFrom}” to “${name}” and saved.` : `Saved “${name}”. It's now in every toy's pattern list (marked ★).`;
});
$('#pd-delete').addEventListener('click', () => {
  if (!editing.id) { newPattern(); return; }
  customPatterns = customPatterns.filter((p) => p.id !== editing.id);
  savePatterns();
  fillEditorSelect();
  pd.msg.textContent = 'Pattern deleted.';
  newPattern();
});
$('#pd-try').addEventListener('click', () => {
  const tmp = { id: '__try', name: 'Preview', stepMs: editing.stepMs, steps: [...editing.steps], builtin: true };
  const i = BUILTIN.findIndex((p) => p.id === '__try');
  if (i >= 0) BUILTIN[i] = tmp; else BUILTIN.push(tmp);
  for (const toy of toys.values()) { toy.mode = 'pattern'; toy.patternId = '__try'; toy.phase = 0; toy.running = true; syncToyUI(toy); }
  refreshPatternSelects();
  pd.msg.textContent = toys.size ? 'Playing on all toys. Press STOP ALL to stop.' : 'Connect a toy to try it.';
});
$('#patterns-btn').addEventListener('click', openEditor);

// ---------- record a pattern in the editor ----------
// Record in Edit patterns: you move a Level slider and tap On/Off; it plays live on the toys you pick ("Play on")
// and becomes the pattern's bars, one bar per 0.1 s. While it records, those toys follow it (over their own
// controls and groups); Stop hands them back. Full range (no [ ] limits); min power and the Master level apply.
const PAT_REC_MAX_MS = 5 * 60 * 1000;
const live = { on: false, target: 'all', level: 0.5, power: true, rec: null };
const pr = {
  btn: $('#pd-rec'), playOn: $('#pd-play-on'), time: $('#pd-rec-time'),
  level: $('#pd-live'), out: $('#pd-live-out'), power: $('#pd-live-on'),
};
function liveTargets(toy) {
  if (!live.on) return false;
  const t = live.target;
  if (t === 'all') return true;
  if (t.startsWith('toy:')) return toy.key === t.slice(4);
  return groupOf(toy)?.id === t.slice(6);   // 'group:<id>'
}
function liveLevels(toy) {
  const v = live.power ? live.level : 0;
  return Array(toy.motors).fill(v);
}
function fillPlayOn() {
  const keep = pr.playOn.value || live.target;
  const groups = document.createElement('optgroup');
  groups.label = 'Groups';
  groups.append(...toyGroups.map((g) => new Option(g.name, `group:${g.id}`)));
  const list = document.createElement('optgroup');
  list.label = 'One toy';
  list.append(...byName([...toys.values()].map((t) => ({ toy: t, name: shownName(t) }))).map((x) => new Option(x.name, `toy:${x.toy.key}`)));
  pr.playOn.replaceChildren(new Option('All toys', 'all'), ...(toyGroups.length ? [groups] : []), ...(toys.size ? [list] : []));
  pr.playOn.value = [...pr.playOn.options].some((o) => o.value === keep) ? keep : 'all';
  live.target = pr.playOn.value;
}
function showLive() {
  pr.out.value = `${Math.round(live.level * 100)}%`;
  pr.power.textContent = live.power ? 'On' : 'Off';
  pr.power.setAttribute('aria-pressed', String(live.power));
  pr.btn.textContent = live.rec ? '■ Stop' : '● Record';
  pr.btn.classList.toggle('recording', !!live.rec);
}
function startPatternRec() {
  fillPlayOn();
  const now = performance.now();
  live.rec = { start: now, last: now, steps: [] };
  live.on = true;
  keeper.blocked = false;
  updateKeeper();
  const reach = [...toys.values()].filter((t) => t.connected && liveTargets(t)).length;
  pd.msg.textContent = reach ? `Recording. Playing on ${reach} toy${reach > 1 ? 's' : ''}.` : 'Recording. No toy connected there, so nothing moves.';
  showLive();
}
function capturePatternRec(now) {
  const rec = live.rec;
  const n = Math.floor((now - rec.last) / REC_STEP_MS);
  if (n <= 0 && rec.steps.length) return;
  rec.last += Math.max(n, 1) * REC_STEP_MS;
  const v = live.power ? +live.level.toFixed(2) : 0;
  for (let s = 0; s < Math.max(n, 1); s++) rec.steps.push(v);
  pr.time.textContent = `${fmtTime(now - rec.start)} recorded`;
  if (now - rec.start >= PAT_REC_MAX_MS) { stopPatternRec(); pd.msg.textContent = 'Stopped at the 5-minute limit. Name it and tap Save pattern.'; }
}
function stopPatternRec(keep = true) {
  const rec = live.rec;
  live.rec = null;
  live.on = false;
  showLive();
  if (!rec || !keep) return;
  if (rec.steps.length < 5) { pd.msg.textContent = 'Too short to keep: record at least half a second.'; pr.time.textContent = ''; return; }
  // A recording is always a new pattern, so it can't overwrite one you saved.
  editing = { id: '', name: 'My recording', stepMs: REC_STEP_MS, steps: rec.steps };
  pd.select.value = '';
  renderEditor();
  pd.msg.textContent = `Recorded ${fmtTime(rec.steps.length * REC_STEP_MS)}. Touch it up by drawing if you like, name it and tap Save pattern.`;
}
pr.btn.addEventListener('click', () => (live.rec ? stopPatternRec() : startPatternRec()));
pr.playOn.addEventListener('change', () => { live.target = pr.playOn.value; });
pr.level.addEventListener('input', () => { live.level = +pr.level.value / 100; showLive(); });
pr.power.addEventListener('click', () => { live.power = !live.power; showLive(); });
dlg.addEventListener('close', () => { if (live.rec) stopPatternRec(false); pr.time.textContent = ''; });

// ---------- sync between devices (the user's private GitHub repo) ----------
// toys.json, patterns.json and recordings.json in the repo, each a map id -> item. Every sync is a three-way merge
// against the last synced copy (toydeck.syncBase): a side that changed an item beats the side that didn't; if both
// changed it, this device wins. Deletions are real deletions. Toys are keyed by Bluetooth device id, which differs
// per device: the same toy added on two devices is merged into one by name (the smaller key wins, on both devices).
// Nothing from the other device changes what a running toy is doing: a connected toy keeps its own slider levels,
// a running toy whose setup changed is stopped, and Override / panel On/Off are not synced.
const SYNC_SECTIONS = { toys: 'toys.json', patterns: 'patterns.json', recordings: 'recordings.json', groups: 'groups.json' };
const SYNCED_KEYS = new Set(['toydeck.toys', 'toydeck.patterns', 'toydeck.recordings', 'toydeck.groups']);
const sync = {
  cfg: store.get('toydeck.syncConfig', null),   // { repo, token } — this device only, never in backups
  base: store.get('toydeck.syncBase', null),    // last merged copy, per section
  cache: {},                                    // per file: { etag, data, sha } (304 = unchanged, free on the rate limit)
  repoOk: false, busy: false, again: false, timer: null, applying: false, rev: 0, last: 0, error: '',
};
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
const byId = (list) => Object.fromEntries(list.map((p) => [p.id, p]));
const toList = (map, order) => [...order.filter((p) => p.id in map).map((p) => map[p.id]),
  ...Object.values(map).filter((p) => !order.some((o) => o.id === p.id))];

function merge3(base, local, remote, mergeItem) {
  const out = {};
  for (const id of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
    const sb = base[id] && stable(base[id]), sl = local[id] && stable(local[id]), sr = remote[id] && stable(remote[id]);
    let v;
    if (mergeItem && local[id] && remote[id]) v = mergeItem(base[id] ?? {}, local[id], remote[id]);
    else if (sl === sr || sr === sb) v = local[id];   // same, or only this device changed it
    else if (sl === sb) v = remote[id];          // only the other device changed (or deleted) it
    else v = local[id] ?? remote[id];            // both changed: this device wins; deleted here but edited there: keep the edit
    if (v !== undefined) out[id] = v;
  }
  return out;
}
// Toy settings merge setting by setting, and per motor for per-motor settings. Whole-toy merging let a device (or a
// second window) that had only moved a slider send back its old padlocks, limits and minimums with the slider, so
// padlocks flipped on their own (seen in the sync repo 2026-11-22). A setting missing on one side (an older copy of
// the app) counts as unchanged, never as "turned off".
const PER_MOTOR = new Set(['levels', 'limits', 'limitLocks', 'minLocks', 'minPowers', 'motorTypes', 'patMotors']);
const pick3 = (b, l, r) => {
  const sl = stable(l), sr = stable(r);
  return sl === sr || sr === stable(b) ? l : sl === stable(b) ? r : l;   // both changed: this device wins
};
function mergeToy(base, local, remote) {
  const out = {};
  for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const b = base[k], l = local[k], r = remote[k];
    if (r === undefined) out[k] = l;
    else if (l === undefined) out[k] = r;
    else if (PER_MOTOR.has(k) && [b, l, r].every((a) => Array.isArray(a) && a.length === l.length)) out[k] = l.map((_, i) => pick3(b[i], l[i], r[i]));
    else out[k] = pick3(b, l, r);
  }
  return out;
}
// Groups merge setting by setting too, and each section (Vibe, Thrust...) per setting, so moving one slider on the
// phone never sends back an old pattern choice or membership from the PC.
function mergeGroup(base, local, remote) {
  const out = mergeToy(base, local, remote);
  if (local.sections && remote.sections) {
    const b = base.sections ?? {};
    out.sections = {};
    for (const t of new Set([...Object.keys(local.sections), ...Object.keys(remote.sections)])) {
      const l = local.sections[t], r = remote.sections[t];
      out.sections[t] = l && r ? mergeToy(b[t] ?? {}, l, r) : (l ?? r);
    }
  }
  return out;
}
// A toy is in one group at a time. After a merge (or a restore) a toy in two groups stays in the one this device had
// it in, else the first; toys that no longer exist leave their group.
function oneGroupEach(map, prefer, toyKeys) {
  const owner = {};
  for (const g of prefer) if (g.id in map) for (const k of g.members) owner[k] ??= g.id;
  for (const id of Object.keys(map).sort()) for (const k of map[id].members ?? []) owner[k] ??= id;
  for (const [id, g] of Object.entries(map)) {
    const members = (g.members ?? []).filter((k) => owner[k] === id && (!toyKeys || toyKeys.has(k)));
    if (stable(members) !== stable(g.members)) map[id] = { ...g, members };
  }
}
// Same toy added separately on two devices -> one entry. Two toys with one name added on the SAME device are two toys.
function dedupeToys(merged, local, remote) {
  const rename = {}, byName = {};
  for (const key of Object.keys(merged).sort()) {
    const name = merged[key].name;
    const other = name && name !== 'Toy' ? byName[name] : undefined;
    if (other && (key in local) !== (other in local) && (key in remote) !== (other in remote)) {
      rename[key] = other;
      delete merged[key];
    } else if (!other) byName[name] = key;
  }
  return rename;
}

const b64encode = (str) => {
  const bytes = new TextEncoder().encode(str);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
function ghFetch(path, opts = {}) {
  // toydeck.syncApi: test hook only (a local fake GitHub); real use never sets it
  return fetch(`${store.get('toydeck.syncApi', 'https://api.github.com')}/repos/${sync.cfg.repo}${path}`, {
    cache: 'no-store',
    ...opts,
    headers: { Authorization: `Bearer ${sync.cfg.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...opts.headers },
  });
}
function ghError(r, what) {
  const e = new Error(r.status === 401 ? 'GitHub didn\'t accept the token (wrong or expired)'
    : r.status === 403 || r.status === 404 ? `the token can't ${what} ${sync.cfg.repo}`
      : `GitHub answered ${r.status} (${what})`);
  e.conflict = r.status === 409 || r.status === 422;   // someone else wrote first: read again and retry
  return e;
}
async function readRemote(file) {
  const c = sync.cache[file];
  const r = await ghFetch(`/contents/${file}`, { headers: c?.etag ? { 'If-None-Match': c.etag } : {} });
  if (r.status === 304) return { ...c, data: structuredClone(c.data) };   // a copy: see applyMerged
  if (r.status === 404) return { data: null, sha: null };   // repo access was checked first: the file just isn't there yet
  if (!r.ok) throw ghError(r, 'read');
  const j = await r.json();
  let text = j.encoding === 'base64' && j.content ? b64decode(j.content) : null;
  if (text == null) {   // over 1 MB: the contents API leaves it out, the blob API doesn't
    const b = await ghFetch(`/git/blobs/${j.sha}`);
    if (!b.ok) throw ghError(b, 'read');
    text = b64decode((await b.json()).content);
  }
  const out = { etag: r.headers.get('ETag'), data: JSON.parse(text), sha: j.sha };
  sync.cache[file] = out;
  return { ...out, data: structuredClone(out.data) };
}
async function writeRemote(file, data, sha) {
  tlog('sync', `writing ${file}`);
  const device = navigator.userAgentData?.platform || (/Android|iPhone|iPad/.test(navigator.userAgent) ? 'phone' : 'computer');
  const r = await ghFetch(`/contents/${file}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: `ToyDeck sync from ${device}`, content: b64encode(JSON.stringify(data)), ...(sha ? { sha } : {}) }),
  });
  if (!r.ok) throw ghError(r, 'write to');
  sync.cache[file] = { etag: null, data: structuredClone(data), sha: (await r.json()).content.sha };
}

async function syncOnce() {
  if (!sync.repoOk) {
    const r = await ghFetch('');
    if (!r.ok) throw ghError(r, 'see');
    if (!(await r.json()).permissions?.push) throw new Error(`the token can only read ${sync.cfg.repo} (give it Contents: Read and write)`);
    sync.repoOk = true;
  }
  const rev = sync.rev;
  const base = { toys: {}, patterns: {}, recordings: {}, groups: {}, ...sync.base };   // groups.json is newer than the rest
  // A real copy: the saved toy settings share arrays with the live toy, and a slider moved while this sync waits on
  // GitHub must not count as part of what was sent (see applyMerged).
  // Groups, patterns and recordings too: a group's member list was shared with the sync base, so tying a toy in
  // changed the base as well, the next sync took GitHub's older list as the newer one and the toy fell out of its
  // group (2026-12-27).
  const local = structuredClone({ toys: toySettings, patterns: byId(customPatterns), recordings: byId(recordings), groups: byId(toyGroups) });
  const remote = {}, sha = {};
  for (const [name, file] of Object.entries(SYNC_SECTIONS)) {
    const got = await readRemote(file);
    sha[name] = got.sha;
    // A missing file means "nothing new from there", never "everything was deleted".
    remote[name] = got.data ?? base[name];
  }
  const merged = {};
  const mergers = { toys: mergeToy, groups: mergeGroup };
  for (const name of Object.keys(SYNC_SECTIONS)) merged[name] = merge3(base[name], local[name], remote[name], mergers[name]);
  const rename = dedupeToys(merged.toys, local.toys, remote.toys);
  for (const r of Object.values(merged.recordings)) {
    if (rename[r.toyKey]) merged.recordings[r.id] = { ...r, toyKey: rename[r.toyKey] };
  }
  for (const g of Object.values(merged.groups)) {
    if (g.members?.some((k) => rename[k])) merged.groups[g.id] = { ...g, members: [...new Set(g.members.map((k) => rename[k] ?? k))] };
  }
  oneGroupEach(merged.groups, toyGroups, new Set(Object.keys(merged.toys)));
  for (const [name, file] of Object.entries(SYNC_SECTIONS)) {
    if (!sha[name] || stable(merged[name]) !== stable(remote[name])) await writeRemote(file, merged[name], sha[name]);
  }
  // `merged` is on GitHub now, so it is the new base, even if something changed here while this sync waited.
  // (Retrying with the old base made this device's own sent copy look like the other device's change; a slider moved
  // back to an earlier value then lost to it, and a "changed" minimum stopped a running toy. 2026-12-23.)
  sync.base = structuredClone(merged);   // a copy: the live groups and toys are built from `merged` below
  store.set('toydeck.syncBase', merged);
  // Never move a control under the user's finger: wait until they let go (at most 30 s).
  await handsFree();
  // Changes made here meanwhile win; only what the other device changed is put in. In the usual case nothing moved
  // meanwhile and this is just `merged`. The change made meanwhile has its own sync queued (sync.rev moved on).
  const now = structuredClone({ toys: toySettings, patterns: byId(customPatterns), recordings: byId(recordings), groups: byId(toyGroups) });
  const next = {};
  for (const name of Object.keys(SYNC_SECTIONS)) next[name] = merge3(local[name], now[name], merged[name], mergers[name]);
  if (sync.rev !== rev) tlog('sync', 'something changed here during the sync: kept this device\'s new values');
  if (Object.keys(SYNC_SECTIONS).some((n) => stable(next[n]) !== stable(now[n])) || Object.keys(rename).length) applyMerged(next, rename, now);
}

// Is the user touching a control right now? Pointers held down, or a slider moved in the last 0.8 s (keyboard too).
const hands = { down: new Set(), last: 0 };
document.addEventListener('pointerdown', (e) => { hands.down.add(e.pointerId); hands.last = performance.now(); }, true);
for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, (e) => { hands.down.delete(e.pointerId); hands.last = performance.now(); }, true);
addEventListener('blur', () => hands.down.clear());
document.addEventListener('input', () => { hands.last = performance.now(); }, true);
async function handsFree(maxMs = 30000) {
  const t0 = performance.now();
  let logged = false;
  while ((hands.down.size || performance.now() - hands.last < 800) && performance.now() - t0 < maxMs) {
    if (!logged) { tlog('sync', 'waiting for you to let go before updating the screen'); logged = true; }
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function syncNow() {
  if (!sync.cfg) return;
  if (sync.busy) { sync.again = true; return; }
  clearTimeout(sync.timer);
  sync.timer = null;
  sync.busy = true;
  renderSyncStatus();
  tlog('sync', 'sync started');
  try {
    for (let attempt = 0; ; attempt++) {
      try { await syncOnce(); break; } catch (e) { tlog('sync', `try ${attempt + 1} failed: ${e.message}`); if (!e.conflict || attempt >= 3) throw e; }
    }
    sync.error = '';
    sync.last = Date.now();
    tlog('sync', 'sync done');
  } catch (e) {
    sync.error = e.name === 'TypeError' ? 'no connection to GitHub' : e.message;
    tlog('sync', `sync failed: ${sync.error}`);
    if (/token/.test(sync.error)) sync.repoOk = false;
  } finally {
    sync.busy = false;
    renderSyncStatus();
    if (sync.again) { sync.again = false; syncNow(); }
  }
}
onStoreSet = (key) => {
  if (!SYNCED_KEYS.has(key) || sync.applying) return;
  sync.rev++;
  if (!sync.cfg) return;
  clearTimeout(sync.timer);
  sync.timer = setTimeout(syncNow, 4000);   // a burst of slider moves becomes one upload
};

// Put a merged copy into this device: settings, cards, patterns, recordings.
// `local` is what this device sent. A toy whose merged settings equal it got nothing new from the other device, so it
// is left exactly as it is now: putting the sent copy back would undo a slider still being dragged, and a minimum
// power that "changed" that way used to stop a running toy (2026-12-23).
function applyMerged(m, rename, local) {
  tlog('sync', 'putting in changes from the other device');
  // A copy: `m` holds objects that are also in the sync cache (the last copy read from or written to GitHub). A group
  // renamed or a toy taken out here would change that copy too, and the next sync would see nothing to send.
  m = structuredClone(m);
  sync.applying = true;
  const untouched = new Set();
  const groupsChanged = !local || stable(m.groups ?? {}) !== stable(local.groups);
  try {
    for (const [from, to] of Object.entries(rename)) {
      const toy = toys.get(from);
      if (toy && !toys.has(to)) { toys.delete(from); toy.key = to; toys.set(to, toy); }
    }
    for (const k of Object.keys(toySettings)) if (!(k in m.toys)) delete toySettings[k];
    Object.assign(toySettings, m.toys);
    for (const [key, saved] of Object.entries(m.toys)) {
      const toy = toys.get(key);
      const mine = local?.toys[key];
      if (toy && mine && !Object.values(rename).includes(key) && stable(mine) === stable(saved)) {
        untouched.add(toy);
        toySettings[key] = mine;
        continue;
      }
      if (toy) { applySavedSettings(toy, saved, mine); continue; }
      const t = makeToy(key, saved);
      t.collapsed = true;
      toys.set(key, t);
      buildToyCard(t);
    }
    for (const toy of [...toys.values()]) {
      if (toy.key in m.toys || toy.connected) continue;   // forgotten on the other device; a connected toy stays
      toys.delete(toy.key);
      if (fullToy === toy) leaveFullScreen();
      toy.ui?.el.remove();
    }
    customPatterns = toList(m.patterns, customPatterns);
    recordings = toList(m.recordings, recordings);
    toyGroups = toList(m.groups ?? {}, toyGroups);
    for (const id of [...tgRun.keys()]) if (!toyGroups.some((g) => g.id === id)) tgRun.delete(id);   // deleted there
    store.set('toydeck.toys', toySettings);
    store.set('toydeck.patterns', customPatterns);
    store.set('toydeck.recordings', recordings);
    store.set('toydeck.groups', toyGroups);
    stopOrphanedPatterns();
    for (const toy of toys.values()) {
      if (findPattern(toy.patternId).id === toy.patternId) continue;
      toy.patternId = BUILTIN[0].id;   // deleted there
      untouched.delete(toy);
    }
    refreshPatternSelects();
    renderGroups();
    renderGroupCards();
    for (const toy of toys.values()) if (toy.ui && (groupsChanged || !untouched.has(toy))) syncToyUI(toy);
    $('#empty').hidden = toys.size > 0;
    updateCount();
  } finally {
    sync.applying = false;
  }
}

function applySavedSettings(toy, s, sent) {
  // What the other device changed is judged against what this device sent, not against the live toy: a minimum
  // power slider still being dragged here is not "the setup changed on your other device".
  // Minimum power isn't part of it: a new minimum just applies, the toy keeps running.
  const setupOf = (x) => stable([x.motors, x.slots, x.motorTypes]);
  const setupBefore = sent ? setupOf(sent) : setupOf(toy);
  if (!toy.device && s.name) toy.name = s.name;
  toy.motors = s.motors ?? toy.motors;
  toy.slots = fitSlots(s.slots, toy.motors);
  toy.motorTypes = Array.from({ length: 4 }, (_, i) => (s.motorTypes?.[i] in MOTOR_TYPES ? s.motorTypes[i] : 'vibe'));
  toy.minPowers = readMinPowers(s);
  toy.limits = readLimits(s);
  toy.limitLocks = readLimitLocks(s);
  toy.minLocks = readMinLocks(s);
  toy.patMotors = readPatMotors(s);
  toy.linked = s.linked ?? true;
  if (!toy.connected) toy.levels = Array.from({ length: 4 }, (_, i) => s.levels?.[i] ?? 0);
  toy.hasHeat = s.hasHeat ?? false;
  toy.hasSuck = s.hasSuck ?? false;
  toy.suckLevels = s.suckLevels ?? 5;
  for (const k of Object.keys(EXTRAS)) toy.hasExtra[k] = (s.extras ?? []).includes(k);
  // Features removed on the other device go off here too; a running toy whose motor setup changed stops.
  if (!toy.hasHeat && toy.heat) setHeat(toy, false);
  if ((!toy.hasSuck && toy.suck) || toy.suck > toy.suckLevels) setSuction(toy, toy.hasSuck ? toy.suckLevels : 0);
  for (const k of extrasOn(toy)) if (!toy.hasExtra[k]) setExtra(toy, k, false);
  if (sent) {
    const diff = Object.keys({ ...sent, ...s }).filter((k) => stable(sent[k]) !== stable(s[k]));
    tlog('sync', `${shownName(toy)}: from the other device: ${diff.map((k) => `${k} ${stable(sent[k])} → ${stable(s[k])}`).join('; ') || 'nothing'}`);
  }
  if (toy.running && setupOf(sent ? s : toy) !== setupBefore) {
    stopToy(toy);
    say(`${shownName(toy)}'s setup changed on your other device, so it stopped. Press Start.`, true);
  }
  const { ui } = toy;
  if (!ui) return;
  ui.link.checked = toy.linked;
  ui.motors.value = String(toy.motors);
  ui.hasHeat.checked = toy.hasHeat;
  ui.hasSuck.checked = toy.hasSuck;
  ui.suckLevels.value = String(toy.suckLevels);
  ui.el.querySelectorAll('[data-has-extra]').forEach((cb) => { cb.checked = toy.hasExtra[cb.dataset.hasExtra]; });
  renderToyName(toy);
  syncToyUI(toy);
  renderFeatures(toy);
}

// Sync dialog + status line
const sd = { dlg: $('#sync-dialog'), repo: $('#sd-repo'), token: $('#sd-token'), msg: $('#sd-msg'), off: $('#sd-off'), now: $('#sd-now') };
function syncStatusText() {
  if (!sync.cfg) return 'Sync is off on this device.';
  if (sync.busy) return 'Syncing…';
  if (sync.error) return `Sync problem: ${sync.error}.`;
  if (sync.last) return `Synced ${new Date(sync.last).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;
  return 'Sync is on.';
}
function renderSyncStatus() {
  const text = syncStatusText();
  const btn = $('#sync-devices');
  btn.title = text;
  btn.classList.toggle('sync-bad', !!sync.cfg && !!sync.error);
  btn.classList.toggle('sync-on', !!sync.cfg && !sync.error);
  sd.msg.textContent = text;
  sd.off.hidden = sd.now.hidden = !sync.cfg;
}
$('#sync-devices').addEventListener('click', () => {
  const owner = location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : '';
  sd.repo.value = sync.cfg?.repo ?? (owner ? `${owner}/toydeck-sync` : '');
  sd.token.value = '';
  sd.token.placeholder = sync.cfg ? 'Saved on this device (leave empty to keep it)' : 'github_pat_…';
  renderSyncStatus();
  sd.dlg.showModal();
});
$('#sd-save').addEventListener('click', async () => {
  const repo = sd.repo.value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/+$/, '');
  const token = sd.token.value.trim() || sync.cfg?.token;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { sd.msg.textContent = 'Repo should look like yourname/toydeck-sync.'; return; }
  if (!token) { sd.msg.textContent = 'Paste the access token first.'; return; }
  if (sync.cfg && sync.cfg.repo !== repo) { sync.base = null; store.set('toydeck.syncBase', null); }
  sync.cfg = { repo, token };
  sync.repoOk = false;
  sync.cache = {};
  store.set('toydeck.syncConfig', sync.cfg);
  sd.token.value = '';
  await syncNow();
  if (!sync.error) say('Sync is on. Your other devices follow within about 30 seconds.');
});
sd.now.addEventListener('click', () => syncNow());
sd.off.addEventListener('click', () => confirmTap(sd.off, 'Tap again to turn off', () => {
  sync.cfg = null;
  sync.base = null;
  sync.cache = {};
  try { localStorage.removeItem('toydeck.syncConfig'); localStorage.removeItem('toydeck.syncBase'); } catch { /* storage blocked */ }
  renderSyncStatus();
  say('Sync is off on this device. Your settings here are unchanged.');
}));
function startSync() {   // every call is a no-op while sync is off on this device
  renderSyncStatus();
  syncNow();
  setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 30000);
  document.addEventListener('visibilitychange', () => syncNow());   // back to the app: pick up changes; leaving: send pending ones
}

// ---------- startup ----------
// Show every toy connected before, so it's one tap (or zero) to get it back.
for (const [key, saved] of Object.entries(toySettings)) {
  const toy = makeToy(key, saved);
  toy.collapsed = true;   // toys already in the system open minimized: tap the card to open it
  toys.set(key, toy);
  buildToyCard(toy);
}
updateCount();
renderGroupCards();   // after the toys exist (and after the sync helpers it uses are defined)
setInterval(refreshGroupCards, 250);
startSync();

if (!('bluetooth' in navigator)) {
  $('#unsupported').hidden = false;
  $('#add-toy').disabled = true;
} else {
  $('#add-toy').addEventListener('click', addToy);
  autoReconnect();
}

// Install button (Chrome / Edge). Hidden unless the browser can actually install.
const installBtn = $('#install-app');
const supportsWebInstall = typeof Navigator.prototype.install === 'function';
let deferredPrompt;
if (supportsWebInstall) installBtn.hidden = false;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  if (!supportsWebInstall) installBtn.hidden = false;
});
installBtn.addEventListener('click', async () => {
  if (installBtn.getAttribute('aria-disabled') === 'true') return;
  installBtn.setAttribute('aria-disabled', 'true');
  try {
    if (supportsWebInstall) {
      await navigator.install();
      installBtn.hidden = true;
    } else if (deferredPrompt) {
      const ev = deferredPrompt;
      deferredPrompt = undefined;
      await ev.prompt();
      const { outcome } = await ev.userChoice;
      say(outcome === 'accepted' ? 'ToyDeck installed.' : 'Install canceled.');
      if (!deferredPrompt) installBtn.hidden = true;
    }
  } catch (err) {
    say(err.name === 'AbortError' ? 'Install canceled.' : 'Install could not start.');
  } finally {
    installBtn.removeAttribute('aria-disabled');
  }
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* offline support is optional */ });
}

// Restart: stop every toy, fetch the newest version of the app, reload. Saved toys reconnect by themselves.
const restartBtn = $('#restart-app');
restartBtn.addEventListener('click', async () => {
  if (restartBtn.disabled) return;
  restartBtn.disabled = true;
  restartBtn.textContent = 'Restarting…';
  stopAll();
  await new Promise((r) => setTimeout(r, 400));   // let the stop commands reach the toys
  if (sync.cfg) {   // send this device's changes first; the reloaded app then fetches the other device's
    restartBtn.textContent = 'Syncing…';
    const syncFirst = async () => {
      while (sync.busy) await new Promise((r) => setTimeout(r, 200));   // let a sync already running finish
      await syncNow();
    };
    await Promise.race([syncFirst(), new Promise((r) => setTimeout(r, 10000))]);   // never stuck on a slow network
    restartBtn.textContent = 'Restarting…';
  }
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();                           // picks up a new version of the offline cache
  } catch { /* offline: reload the cached copy */ }
  location.reload();
});

// ---------- troubleshooting log: what the user does, errors, and the on/off switch ----------
{
  // Which toy and which control: "J-VibTrefoil · Vibe minimum"
  const where = (el) => {
    const card = el.closest('article.toy');
    const toy = card && [...toys.values()].find((t) => t.ui?.el === card);
    const label = el.getAttribute('aria-label') || el.closest('label')?.innerText.split('\n')[0].trim()
      || el.textContent.trim().split('\n')[0] || el.className;
    return `${toy ? `${toy.name} · ` : ''}${label.slice(0, 60)}`;
  };
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement) || el.id === 'tlog-on' || el.type === 'password') return;
    tlog('you', `${where(el)} = ${el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value}`);
  }, true);
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button, summary');
    if (b && !b.closest('#tlog-box')) tlog('you', `tapped ${where(b)}`);
  }, true);
  document.addEventListener('pointerup', (e) => {   // a [ or ] bracket let go: its new limits
    const h = e.target.closest?.('.lim');
    if (h) tlog('you', `${where(h)} → ${h.getAttribute('aria-valuenow')}%`);
  }, true);
  document.addEventListener('keydown', (e) => { if (e.code === 'Space') tlog('you', `Space key (on ${e.target.tagName.toLowerCase()})`); }, true);
  addEventListener('error', (e) => tlog('error', `${e.message} @${e.lineno}`));
  addEventListener('unhandledrejection', (e) => tlog('error', `unhandled: ${e.reason?.message ?? e.reason}`));
  document.addEventListener('visibilitychange', () => tlog('app', `app ${document.visibilityState}`));

  const on = $('#tlog-on');
  on.checked = tl.on;
  on.addEventListener('change', () => {
    if (on.checked) { tl.on = true; tlog('app', `log on (${tlDevice}, ${navigator.userAgent})`); }
    else { tlog('app', 'log off'); uploadTlog(); tl.on = false; }
    store.set('toydeck.tlogOn', tl.on);
  });
  $('#tlog-box').addEventListener('toggle', renderTlog);
  $('#tlog-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(tl.items.join('\n')); say('Troubleshooting log copied.'); }
    catch { say('Could not copy: select the text in the box instead.'); }
  });
  $('#tlog-clear').addEventListener('click', () => confirmTap($('#tlog-clear'), 'Tap again to clear', () => {
    tl.items = [];
    store.set('toydeck.tlog', tl.items);
    tl.dirty = true;
    renderTlog();
  }));
  if (tl.on) tlog('app', `app opened (${tlDevice})`);
}
