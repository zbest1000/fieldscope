// Config-backup workflow (§12 drift detection). A read-only diagnostics tool
// can't push a device's config back — but it can capture the readable state as a
// named baseline and tell you, in plain English, exactly what drifted since.
//
// A backup is a *normalized snapshot*: the driver's identity fields plus every
// point the read/browse verbs surface, flattened into a stable, sorted list of
// { key, point, value, type } entries. Normalization is what makes it diffable
// across protocols — the same shape whether the points came from Modbus holding
// registers, a BACnet object-list, or an OPC UA endpoint enumeration.
//
// Capture drives the driver through its own read-oriented verbs (identify →
// browse → any explicit reads), so one call produces a complete artifact-backed
// snapshot. Drift diff aligns two snapshots by point key and classifies each as
// added / removed / changed / unchanged, with a severity a rulepack-style
// verdict can render.

// Pull a flat, stable point list out of the artifacts a capture produced.
// Sources, in order of precedence (later overrides earlier on key collision):
//   1. identify — scalar result fields become `identity/<field>` points
//   2. browse / read — every `result.tree[].points[]` entry
export function normalizeSnapshot(artifacts) {
  const byKey = new Map();
  const put = (group, ref, value, type) => {
    if (value === undefined) return;
    const key = `${group}/${ref}`;
    byKey.set(key, { key, verb, group, point: ref, value: normalizeValue(value), type: type || null });
  };

  const failed = [];
  let verb;
  for (const art of artifacts) {
    if (!art) continue;
    verb = art.verb;
    const problem = readFailure(art);
    if (problem) {
      failed.push({ verb, error: problem });
      continue;
    }
    const result = art.result || {};
    if (art.verb === 'identify') {
      for (const [field, value] of Object.entries(result)) {
        if (isScalar(value) && !TRANSIENT.has(field)) put('identity', field, value, 'identity');
      }
    }
    const tree = result.tree;
    if (Array.isArray(tree)) {
      for (const area of tree) {
        const group = area.area || 'points';
        if (area.error) failed.push({ verb, group, error: String(area.error) });
        for (const p of area.points || []) {
          put(group, p.ref ?? String(p.address ?? ''), p.value, p.type);
        }
      }
    }
  }

  const points = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { points, captured_verbs: artifacts.filter(Boolean).map((a) => a.verb), failed };
}

// Drivers report trouble in the artifact instead of throwing. Returns the reason
// a verb read nothing at all, or null.
function readFailure({ error, result }) {
  const inner = result?.error?.error ?? result?.error;
  if (error || inner) return String(inner || error);
  const tree = result?.tree;
  if (Array.isArray(tree) && tree.length && tree.every((a) => a.error)) return String(tree[0].error);
  return null;
}

// Runtime-transient identity fields that are not configuration and would create
// false drift on every capture (latencies, timestamps, liveness echoes).
const TRANSIENT = new Set(['rtt_ms', 'connect_ms', 'handshake_ms', 'timestamp', 'ts', 'modbus_responding', 'acknowledged']);

function isScalar(v) {
  return v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

// Round floats so imperceptible last-bit noise doesn't register as drift.
function normalizeValue(v) {
  if (typeof v === 'number' && !Number.isInteger(v)) return Math.round(v * 1000) / 1000;
  return v;
}

// Drive a driver through its read-oriented verbs and store the snapshot. `reads`
// is an optional list of param-sets run through the `read` verb and merged in
// (e.g. specific Modbus register blocks with a byte order).
export async function captureConfig(orchestrator, store, sessionId, { name, reads = [] } = {}) {
  const rt = orchestrator.getSession(sessionId);
  const driver = orchestrator.registry.get(rt.driverId);
  const has = (v) => driver.manifest.verbs.includes(v) && driver.verbs[v];
  const artifacts = [];

  if (has('identify')) artifacts.push(await tryVerb(orchestrator, sessionId, 'identify', {}));
  if (has('browse')) artifacts.push(await tryVerb(orchestrator, sessionId, 'browse', {}));
  if (has('read')) {
    for (const r of reads) artifacts.push(await tryVerb(orchestrator, sessionId, 'read', r));
  }

  const address = rt.port ? `${rt.host}:${rt.port}` : rt.host;
  const snapshot = normalizeSnapshot(artifacts);
  // An empty snapshot is not a baseline: compared later, it would call every
  // point new, and an offline device would look like one that lost them all.
  if (!snapshot.points.length) {
    const why = snapshot.failed[0]?.error;
    throw new Error(`nothing could be read from ${address}${why ? ` (${why})` : ''}`);
  }
  const row = store.saveBackup({
    session_id: sessionId,
    driver_id: rt.driverId,
    name: name || `${rt.driverId} backup`,
    address,
    snapshot,
    connection: describeConnection(driver.manifest, rt),
  });
  return { backup: row, artifacts: artifacts.map((a) => a.id).filter(Boolean) };
}

// What a later recheck needs to reach the same device. Logins are not stored,
// because the evidence folder is not encrypted; `needs` says which are missing.
function describeConnection({ connection }, rt) {
  const settings = {};
  const needs = [];
  for (const [key, value] of Object.entries(rt.settings)) {
    if (!connection[key].secret) settings[key] = value;
    else if (value !== connection[key].default) needs.push(key);
  }
  return { unit_id: rt.unitId, settings, needs };
}

// Full settings for a baseline's device, taking logins from `known` or from an
// open session to the same device.
export function baselineSettings(orchestrator, base, known = {}) {
  const { settings = {}, needs = [] } = base.connection || {};
  const { host, port } = splitAddress(base.address);
  const open = [...orchestrator.sessions.values()].filter((s) => s.driverId === base.driver_id && s.host === host && (s.port || undefined) === port);
  const out = { ...settings };
  for (const key of needs) {
    out[key] = known[key] ?? open.find((s) => s.settings[key] != null)?.settings[key];
    if (out[key] == null) throw new Error(`the ${key} is not stored; connect to ${base.address} with it, then try again`);
  }
  return out;
}

async function tryVerb(orchestrator, sessionId, verb, params) {
  try {
    return await orchestrator.runVerb(sessionId, verb, params);
  } catch (err) {
    return { verb, error: err.message };
  }
}

// Diff two snapshots by point key. Returns per-point rows plus a summary and an
// overall severity: `ok` when nothing drifted, `warn` when values changed or
// points appeared/disappeared.
export function diffSnapshots(baseSnap, currSnap) {
  const base = new Map((baseSnap.points || []).map((p) => [p.key, p]));
  const curr = new Map((currSnap.points || []).map((p) => [p.key, p]));
  const rows = [];
  let changed = 0;
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  let unread = 0;
  // A point missing because the read failed was not removed: nobody knows.
  // Baselines from 0.1.0 do not record the verb; only identify used "identity".
  const verbOf = (p) => p.verb ?? (p.group === 'identity' ? 'identify' : 'browse');
  const notRead = (snap, p) => (snap.failed || []).some((f) => f.verb === verbOf(p) && (f.group == null || f.group === p.group));

  const keys = [...new Set([...base.keys(), ...curr.keys()])].sort();
  for (const key of keys) {
    const b = base.get(key);
    const c = curr.get(key);
    if (b && c) {
      const same = eq(b.value, c.value);
      rows.push({ key, group: b.group, point: b.point, type: b.type, status: same ? 'unchanged' : 'changed', before: b.value, after: c.value });
      if (same) unchanged += 1; else changed += 1;
    } else if (notRead(b ? currSnap : baseSnap, b || c)) {
      const p = b || c;
      rows.push({ key, group: p.group, point: p.point, type: p.type, status: 'unread', before: b?.value ?? null, after: c?.value ?? null });
      unread += 1;
    } else if (b) {
      rows.push({ key, group: b.group, point: b.point, type: b.type, status: 'removed', before: b.value, after: null });
      removed += 1;
    } else {
      rows.push({ key, group: c.group, point: c.point, type: c.type, status: 'added', before: null, after: c.value });
      added += 1;
    }
  }

  const drifted = changed + added + removed;
  return {
    summary: { total: rows.length, unchanged, changed, added, removed, unread, drifted },
    severity: drifted || unread ? 'warn' : 'ok',
    title: (drifted
      ? `Config drift: ${drifted} point(s) differ from baseline (${changed} changed, ${added} new, ${removed} gone)`
      : unread ? 'No config drift in the points that could be read' : 'No config drift — every point matches the baseline')
      + (unread ? `; ${unread} point(s) could not be read` : ''),
    rows,
  };
}

function eq(a, b) {
  return String(a) === String(b);
}

// Split a stored `host:port` (or bare host) address back into parts. IPv6 is
// out of scope for the sim targets; a bare host keeps port undefined.
function splitAddress(address) {
  const s = String(address || '');
  const i = s.lastIndexOf(':');
  if (i < 0) return { host: s, port: undefined };
  const port = Number(s.slice(i + 1));
  return Number.isInteger(port) ? { host: s.slice(0, i), port } : { host: s, port: undefined };
}

// Re-capture a baseline's device (opening a fresh session to its stored target)
// and diff against the stored snapshot — the one-shot drift check a scheduler or
// the "recheck" button calls. Does not persist the fresh capture by default;
// pass keep=true to store it too.
export async function recheckBaseline(orchestrator, store, baselineId, { reads = [], keep = false, known } = {}) {
  const base = store.getBackup(baselineId);
  if (!base) throw new Error('unknown baseline');
  const { host, port } = splitAddress(base.address);
  const ses = orchestrator.openSession({ driverId: base.driver_id, host, port, unitId: base.connection?.unit_id, settings: baselineSettings(orchestrator, base, known) });
  try {
    const cap = await captureConfig(orchestrator, store, ses.id, { name: `recheck ${base.name}`, reads });
    const diff = diffSnapshots(base.snapshot, cap.backup.snapshot);
    if (!keep) store.deleteBackup(cap.backup.id);
    return {
      baseline: { id: base.id, name: base.name },
      current: keep ? { id: cap.backup.id, name: cap.backup.name } : null,
      checked_at: cap.backup.created_at,
      ...diff,
    };
  } finally {
    orchestrator.closeSession(ses.id);
  }
}

// In-process drift watch: periodically recheck a baseline and emit a socket
// event whenever drift is present. Ephemeral (cleared on restart) — a real
// scheduler would persist these, but for a diagnostics workbench a live watch
// that survives the session is the useful unit.
export class DriftWatcher {
  constructor({ orchestrator, store, emit }) {
    this.orchestrator = orchestrator;
    this.store = store;
    this.emit = emit || (() => {});
    this.watches = new Map(); // baselineId -> { timer, intervalMs, last }
  }

  async tick(baselineId) {
    try {
      const result = await recheckBaseline(this.orchestrator, this.store, baselineId, { known: this.watches.get(baselineId)?.known });
      const w = this.watches.get(baselineId);
      if (w) w.last = { at: result.checked_at, severity: result.severity, title: result.title, drifted: result.summary.drifted };
      this.emit('drift', { baselineId, ...result });
      return result;
    } catch (err) {
      const w = this.watches.get(baselineId);
      if (w) w.last = { at: Date.now(), severity: 'error', title: `Check failed: ${err.message}`, error: err.message };
      this.emit('drift', { baselineId, error: err.message });
      return null;
    }
  }

  start(baselineId, intervalS = 300) {
    const base = this.store.getBackup(baselineId);
    if (!base) throw new Error('unknown baseline');
    // Held in memory so the watch outlives the session that supplied the login.
    const known = baselineSettings(this.orchestrator, base);
    this.stop(baselineId);
    const intervalMs = Math.max(10, Number(intervalS) || 300) * 1000;
    const timer = setInterval(() => this.tick(baselineId), intervalMs);
    if (timer.unref) timer.unref();
    this.watches.set(baselineId, { timer, intervalMs, known, last: null });
    this.tick(baselineId); // fire an immediate first check
    return { baselineId, interval_s: intervalMs / 1000, watching: true };
  }

  stop(baselineId) {
    const w = this.watches.get(baselineId);
    if (w) {
      clearInterval(w.timer);
      this.watches.delete(baselineId);
    }
    return { baselineId, watching: false };
  }

  list() {
    return [...this.watches.entries()].map(([baselineId, w]) => ({ baselineId, interval_s: w.intervalMs / 1000, last: w.last }));
  }

  stopAll() {
    for (const [, w] of this.watches) clearInterval(w.timer);
    this.watches.clear();
  }
}
