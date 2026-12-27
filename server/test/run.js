// Fieldscope backend test suite. Exercises the whole loop the architecture is
// built around: manifest → verb → artifact → verdict → evidence → replay/diff,
// plus the double-gated write path. Runs against a local Modbus simulator so it
// needs no real hardware or network.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { DriverRegistry } from '../src/drivers/index.js';
import { EvidenceStore } from '../src/evidence/store.js';
import { RulesEngine } from '../src/rules/engine.js';
import { Orchestrator } from '../src/orchestrator/orchestrator.js';
import { startModbusSim } from './modbus-sim.js';
import { startEipSim } from './eip-sim.js';
import { startMqttBroker } from './mqtt-broker.js';
import { startSnmpAgent } from './snmp-agent.js';
import { startBacnetSim } from './bacnet-sim.js';
import { startDnp3Sim } from './dnp3-sim.js';
import { startIec104Sim } from './iec104-sim.js';
import { startDnsSim } from './dns-sim.js';
import { startNtpSim } from './ntp-sim.js';
import { startHttpSim } from './http-sim.js';
import { startCoapSim } from './coap-sim.js';
import { startS7Sim } from './s7-sim.js';
import { startSparkplugNode } from './sparkplug-node.js';
import { startOpcuaSim } from './opcua-sim.js';
import { startDhcpSim } from './dhcp-sim.js';
import { startProfinetDcpSim } from './profinet-dcp-sim.js';
import * as profinetDcp from '../src/drivers/profinet-dcp.js';
import dgram from 'node:dgram';
import net from 'node:net';
import http from 'node:http';
import yaml from 'js-yaml';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${err.message}`);
  }
}

// Keeps the OPC UA certificate that tests create out of the real data folder.
process.env.FIELDSCOPE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldscope-data-'));

function makeStack() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldscope-test-'));
  const registry = new DriverRegistry();
  const store = new EvidenceStore({ dir });
  const rules = new RulesEngine({ dir: path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'rulepacks') });
  const events = [];
  const orchestrator = new Orchestrator({ registry, store, rules, emit: (e, p) => events.push({ e, p }) });
  return { dir, registry, store, rules, orchestrator, events };
}

// ---- real-server helpers (network exposure tests) ----
const TEST_DIR = path.dirname(new URL(import.meta.url).pathname);

// Run server/index.js as a user would, on a free port with a throwaway store.
// Pass HOST in `env` to set it; otherwise it is unset.
async function startServer(env = {}) {
  const { HOST: _h, FIELDSCOPE_ALLOWED_HOSTS: _a, ...base } = process.env;
  const child = spawn(process.execPath, [path.join(TEST_DIR, '..', 'index.js')], {
    env: { ...base, PORT: '0', FIELDSCOPE_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'fieldscope-srv-')), ...env },
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`server did not start:\n${log}`)); }, 10000);
    const onData = (d) => {
      log += d;
      // The rulepacks line is the last of the startup banner.
      if (/rulepacks: .*\n/.test(log)) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}:\n${log}`)); });
  });
  const port = Number(/backend on http:\/\/\S+:(\d+)/.exec(log)?.[1]);
  return {
    port,
    log: () => log,
    stop: () => new Promise((r) => { child.removeAllListeners('exit'); child.on('exit', r); child.kill('SIGKILL'); }),
  };
}

// Raw request, so tests control Host and Origin (fetch does not allow that).
function request(port, { method = 'GET', url = '/api/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent: false, timeout: 5000 }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, headers: res.headers, text: '' }); });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

const wsUpgrade = (port, headers) => request(port, {
  url: '/socket.io/?EIO=4&transport=websocket',
  headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
});

const canConnect = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port, timeout: 1000 });
  const done = (v) => { s.destroy(); resolve(v); };
  s.on('connect', () => done(true));
  s.on('error', () => done(false));
  s.on('timeout', () => done(false));
});

// Addresses that only reach a listener bound beyond 127.0.0.1: this machine's
// network addresses, plus 127.0.0.2 on Linux, where all of 127/8 is local.
const nonDefaultAddresses = () => [
  ...Object.values(os.networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address),
  ...(process.platform === 'linux' ? ['127.0.0.2'] : []),
];

async function main() {
  console.log('Fieldscope backend tests\n');

  // ---- contract / registry ----
  console.log('contract & registry');
  await test('all driver manifests validate against the contract', () => {
    const reg = new DriverRegistry();
    const list = reg.list();
    assert.ok(list.length >= 5, 'expected at least 5 drivers');
    for (const m of list) {
      assert.ok(m.id && m.domain && Array.isArray(m.verbs));
    }
  });
  await test('modbus manifest is write_capable with the write verb', () => {
    const reg = new DriverRegistry();
    const m = reg.manifest('modbus-tcp');
    assert.strictEqual(m.write_capable, true);
    assert.ok(m.verbs.includes('write'));
  });

  // ---- rules engine ----
  console.log('rules engine');
  await test('rulepacks load from YAML', () => {
    const { rules } = makeStack();
    const packs = rules.listPacks().map((p) => p.rulepack);
    assert.ok(packs.includes('modbus-tcp'));
    assert.ok(packs.includes('icmp'));
  });
  await test('gateway-slave-dead rule matches exception 0x0B', () => {
    const { rules } = makeStack();
    const verdicts = rules.evaluate('modbus-tcp', {
      transport: { tcp_connect: 'success' },
      response: { exception_code: 0x0b },
    });
    assert.strictEqual(verdicts[0].rule_id, 'gateway-answers-slave-dead');
    assert.strictEqual(verdicts[0].severity, 'error');
  });
  await test('healthy rule matches echoed function code', () => {
    const { rules } = makeStack();
    const verdicts = rules.evaluate('modbus-tcp', {
      transport: { tcp_connect: 'success' },
      response: { function_code_echoed: true, exception_code: 'none' },
    });
    assert.strictEqual(verdicts[0].rule_id, 'healthy');
  });
  await test('operator forms (gte) work in icmp rulepack', () => {
    const { rules } = makeStack();
    const v = rules.evaluate('icmp', { reachable: true, loss_pct: 40 });
    assert.strictEqual(v[0].rule_id, 'high-loss');
  });
  await test('nonempty operator distinguishes [] from populated arrays', () => {
    const { rules } = makeStack();
    // Empty arrays must NOT trigger duplicate-name; populated ones must.
    const clean = rules.evaluate('profinet-dcp', { transport: { dcp: 'ok' }, dcp: { count: 2, duplicate_names: [], unconfigured: [] } });
    assert.strictEqual(clean[0].rule_id, 'devices-found');
    const dup = rules.evaluate('profinet-dcp', { transport: { dcp: 'ok' }, dcp: { count: 2, duplicate_names: ['x'], unconfigured: [] } });
    assert.strictEqual(dup[0].rule_id, 'duplicate-name');
  });

  // ---- evidence store ----
  console.log('evidence store');
  await test('artifact persists and hydrates with verdicts', () => {
    const { store } = makeStack();
    const s = store.createSession({ driver_id: 'modbus-tcp', address: '1.2.3.4:502' });
    const saved = store.saveArtifact(s.id, 'modbus-tcp', {
      verb: 'read',
      raw: { hex: 'deadbeef' },
      result: { values: [1, 2, 3] },
      verdicts: [{ severity: 'ok', title: 'fine', next_steps: [] }],
    }, Buffer.from([0xde, 0xad]));
    assert.strictEqual(saved.verb, 'read');
    assert.strictEqual(saved.verdicts.length, 1);
    assert.ok(saved.has_raw);
    const blob = store.readBlob(saved.id);
    assert.strictEqual(blob.length, 2);
  });
  await test('diff aligns two sessions and flags changes', () => {
    const { store } = makeStack();
    const s1 = store.createSession({ driver_id: 'modbus-tcp' });
    const s2 = store.createSession({ driver_id: 'modbus-tcp' });
    store.saveArtifact(s1.id, 'modbus-tcp', { verb: 'read', result: { values: [1] } });
    store.saveArtifact(s2.id, 'modbus-tcp', { verb: 'read', result: { values: [999] } });
    const rows = store.diff(s1.id, s2.id);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].changed, true);
  });

  // ---- modbus driver end-to-end against the simulator ----
  console.log('modbus driver (against simulator)');
  const sim = await startModbusSim({ port: 0 });
  await test('identify → healthy verdict from a live slave', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    const art = await orchestrator.diagnose(ses.id);
    assert.ok(art.verdicts.length > 0);
    assert.strictEqual(art.verdicts[0].severity, 'ok');
  });
  await test('read returns register values with raw bytes', async () => {
    const { orchestrator, store } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    const art = await orchestrator.runVerb(ses.id, 'read', { area: 'holding', address: 0, count: 4 });
    assert.deepStrictEqual(art.result.values, [1000, 1001, 1002, 1003]);
    // raw tx/rx bytes recorded for the Raw tab ("verify the tool")
    assert.ok(art.raw && art.raw.tx && art.raw.rx, 'expected tx/rx hex in raw');
    assert.match(art.raw.rx, /^[0-9a-f]+$/);
  });

  await test('register data-type interpretation (int16 / uint32 / float32, word order)', async () => {
    const { interpretRegisters } = await import('../src/drivers/modbus.js');
    assert.deepStrictEqual(interpretRegisters([0xffff, 0x7fff], 'int16'), [-1, 32767]);
    assert.deepStrictEqual(interpretRegisters([0x0001, 0x0002], 'uint32', 'big'), [0x00010002]); // 65538
    assert.deepStrictEqual(interpretRegisters([0x0001, 0x0002], 'uint32', 'little'), [0x00020001]); // 131073
    assert.deepStrictEqual(interpretRegisters([0xffff, 0xffff], 'int32'), [-1]);
    const f = interpretRegisters([0x4248, 0xf5c3], 'float32', 'big')[0]; // ≈ 50.24
    assert.ok(Math.abs(f - 50.24) < 0.01, `expected ~50.24, got ${f}`);
  });
  await test('all four byte/word orders decode 0x12345678 (ABCD/CDAB/BADC/DCBA)', async () => {
    const { interpretRegisters } = await import('../src/drivers/modbus.js');
    // 0x12345678: bytes A=12 B=34 C=56 D=78. reg0=A,B ; reg1=C,D in ABCD.
    assert.deepStrictEqual(interpretRegisters([0x1234, 0x5678], 'uint32', 'ABCD'), [0x12345678]);
    assert.deepStrictEqual(interpretRegisters([0x5678, 0x1234], 'uint32', 'CDAB'), [0x12345678]); // word swap
    assert.deepStrictEqual(interpretRegisters([0x3412, 0x7856], 'uint32', 'BADC'), [0x12345678]); // byte swap
    assert.deepStrictEqual(interpretRegisters([0x7856, 0x3412], 'uint32', 'DCBA'), [0x12345678]); // both
    // Legacy big/little alias to ABCD/CDAB.
    assert.deepStrictEqual(interpretRegisters([0x1234, 0x5678], 'uint32', 'big'), interpretRegisters([0x1234, 0x5678], 'uint32', 'ABCD'));
    assert.deepStrictEqual(interpretRegisters([0x1234, 0x5678], 'uint32', 'little'), interpretRegisters([0x1234, 0x5678], 'uint32', 'CDAB'));
  });
  await test('string decode + linear scaling (engineering units)', async () => {
    const { interpretRegisters, scaleValues } = await import('../src/drivers/modbus.js');
    // "FS-100" packed big-endian across three registers.
    assert.deepStrictEqual(interpretRegisters([0x4653, 0x2d31, 0x3030], 'string', 'ABCD'), ['FS-100']);
    // Byte-swapped device (BADC swaps the two bytes inside each register).
    assert.deepStrictEqual(interpretRegisters([0x5346, 0x312d, 0x3030], 'string', 'BADC'), ['FS-100']);
    // Trailing NUL padding is trimmed.
    assert.deepStrictEqual(interpretRegisters([0x4142, 0x4300], 'string', 'ABCD'), ['ABC']);
    // Linear scale: 0–27648 → 0–100 %.
    assert.deepStrictEqual(scaleValues([0, 13824, 27648], 100 / 27648, 0), [0, 50, 100]);
    // Offset applies; strings pass through untouched.
    assert.deepStrictEqual(scaleValues([100, 200], 0.1, -5), [5, 15]);
    assert.deepStrictEqual(scaleValues(['FS-100'], 2, 1), ['FS-100']);
  });
  await test('read applies gain/offset scaling end-to-end', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    // Sim holding[0]=1000; scale ×0.1 −50 → 50.
    const art = await orchestrator.runVerb(ses.id, 'read', { area: 'holding', address: 0, count: 1, format: 'uint16', gain: 0.1, offset: -50 });
    assert.deepStrictEqual(art.result.scaling, { gain: 0.1, offset: -50 });
    assert.strictEqual(art.result.values[0], 50);
    assert.strictEqual(art.result.tree[0].points[0].value, 50);
  });
  await test('64-bit interpretation + encode round-trip across all byte orders', async () => {
    const { interpretRegisters, encodeRegisters, registerStride } = await import('../src/drivers/modbus.js');
    assert.strictEqual(registerStride('float64'), 4);
    assert.strictEqual(registerStride('int64'), 4);
    for (const order of ['ABCD', 'CDAB', 'BADC', 'DCBA']) {
      for (const [fmt, val] of [['float64', -1234.5], ['int64', -123456789], ['uint64', 4000000000], ['float32', 3.14], ['int32', -42]]) {
        const regs = encodeRegisters(val, fmt, order);
        assert.strictEqual(regs.length, registerStride(fmt), `${fmt} stride`);
        const back = interpretRegisters(regs, fmt, order)[0];
        if (fmt.startsWith('float')) assert.ok(Math.abs(Number(back) - val) < 0.01, `${fmt}/${order}: ${back} != ${val}`);
        else assert.strictEqual(Number(back), val, `${fmt}/${order}`);
      }
    }
    // A full-range uint64 survives as an exact decimal string (no Number precision loss).
    const max = encodeRegisters('18446744073709551615', 'uint64', 'ABCD');
    assert.strictEqual(interpretRegisters(max, 'uint64', 'ABCD')[0], '18446744073709551615');
  });
  await test('read interprets a register block as uint32 end-to-end', async () => {
    const { interpretRegisters } = await import('../src/drivers/modbus.js');
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    const art = await orchestrator.runVerb(ses.id, 'read', { area: 'holding', address: 0, count: 4, format: 'uint32', word_order: 'big' });
    assert.strictEqual(art.result.format, 'uint32');
    assert.deepStrictEqual(art.result.registers, [1000, 1001, 1002, 1003]); // raw regs preserved
    assert.deepStrictEqual(art.result.values, interpretRegisters([1000, 1001, 1002, 1003], 'uint32', 'big'));
    assert.strictEqual(art.result.values.length, 2);
    // Rendered as an address→value table; 32-bit values stride two registers.
    assert.deepStrictEqual(art.result.tree[0].points.map((p) => p.ref), ['holding:0', 'holding:2']);
  });
  await test('out-of-range / invalid params are rejected before hitting the wire', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    // address max is 65535
    await assert.rejects(() => orchestrator.runVerb(ses.id, 'read', { area: 'holding', address: 99999 }), /address.*≤ 65535/);
    // area must be one of the declared enum options
    await assert.rejects(() => orchestrator.runVerb(ses.id, 'read', { area: 'nonsense' }), /area.*must be one of/);
    // a non-numeric count is rejected
    await assert.rejects(() => orchestrator.runVerb(ses.id, 'read', { count: 'lots' }), /count.*must be a number/);
    // a valid read still works (regression), and undeclared params (timeout) pass through
    const ok = await orchestrator.runVerb(ses.id, 'read', { area: 'holding', address: 0, count: 2, timeout: 1500 });
    assert.deepStrictEqual(ok.result.values, [1000, 1001]);
  });

  await test('exception 0x0B produces the gateway-slave-dead verdict', async () => {
    const exSim = await startModbusSim({ port: 0, exception: 0x0b });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: exSim.port, unitId: 1 });
    const art = await orchestrator.diagnose(ses.id);
    assert.strictEqual(art.verdicts[0].rule_id, 'gateway-answers-slave-dead');
    exSim.server.close();
  });

  // ---- double-gated write path (§4.1) ----
  console.log('write path (double-gate)');
  await test('write is refused when not armed', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    const prep = await orchestrator.prepareWrite(ses.id, { area: 'holding', address: 5, value: 4242 });
    await assert.rejects(() => orchestrator.confirmWrite(ses.id, prep.token), /not ARMED/);
  });
  await test('ARM requires typed confirmation', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port });
    await assert.rejects(async () => orchestrator.arm(ses.id, 'yes'), /typed confirmation/);
  });
  await test('armed + prepared + confirmed write takes and read-back verifies', async () => {
    const { orchestrator, store } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    orchestrator.arm(ses.id, 'ARM');
    const prep = await orchestrator.prepareWrite(ses.id, { area: 'holding', address: 7, value: 4242 });
    assert.strictEqual(prep.proposed_value, 4242);
    const art = await orchestrator.confirmWrite(ses.id, prep.token);
    assert.strictEqual(art.result.ack, true);
    assert.strictEqual(art.result.read_back, 4242);
    assert.strictEqual(art.result.verified, true);
    // mandatory audit entry recorded
    const audit = store.listAudit();
    assert.ok(audit.some((a) => a.action === 'modbus-write'));
  });
  await test('a float32 setpoint writes two registers via FC16 and read-back verifies', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    orchestrator.arm(ses.id, 'ARM');
    const prep = await orchestrator.prepareWrite(ses.id, { area: 'holding', address: 10, value: 50.25, format: 'float32', word_order: 'big' });
    assert.strictEqual(prep.proposed_value, 50.25);
    const art = await orchestrator.confirmWrite(ses.id, prep.token);
    assert.strictEqual(art.result.ack, true);
    assert.strictEqual(art.result.format, 'float32');
    assert.ok(Math.abs(Number(art.result.read_back) - 50.25) < 0.01, `read-back ${art.result.read_back}`);
    assert.strictEqual(art.result.verified, true);
    // Reading the same block back as float32 sees the setpoint.
    const rb = await orchestrator.runVerb(ses.id, 'read', { area: 'holding', address: 10, count: 2, format: 'float32' });
    assert.ok(Math.abs(rb.result.values[0] - 50.25) < 0.01);
  });
  await test('encodeRegisters ∘ interpretRegisters round-trips (int32, word order)', async () => {
    const { encodeRegisters, interpretRegisters } = await import('../src/drivers/modbus.js');
    for (const wo of ['big', 'little']) {
      const regs = encodeRegisters(-123456, 'int32', wo);
      assert.strictEqual(interpretRegisters(regs, 'int32', wo)[0], -123456);
    }
  });
  await test('a confirmation token is one-time', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port });
    orchestrator.arm(ses.id, 'ARM');
    const prep = await orchestrator.prepareWrite(ses.id, { area: 'holding', address: 1, value: 1 });
    await orchestrator.confirmWrite(ses.id, prep.token);
    await assert.rejects(() => orchestrator.confirmWrite(ses.id, prep.token), /no matching prepared write/);
  });

  // ---- IT-tier drivers ----
  console.log('IT-tier drivers');
  await test('tcp-probe reports open against the simulator', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'tcp-probe', host: '127.0.0.1', port: sim.port });
    const art = await orchestrator.runVerb(ses.id, 'connect', { timeout: 1000 });
    assert.strictEqual(art.result.state, 'open');
  });
  await test('tcp-probe filtered/closed produces a verdict on diagnose', async () => {
    const { orchestrator } = makeStack();
    // port 1 on loopback is almost certainly closed → connection refused
    const ses = orchestrator.openSession({ driverId: 'tcp-probe', host: '127.0.0.1', port: 1 });
    const art = await orchestrator.diagnose(ses.id, { timeout: 800 });
    assert.ok(['refused', 'filtered'].includes(art.verdicts[0].rule_id));
  });
  await test('DNS read resolves typed records (A/TXT/MX) against a chosen server', async () => {
    const dnsSim = await startDnsSim({});
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dns', host: '127.0.0.1', port: dnsSim.port });
    const a = await orchestrator.runVerb(ses.id, 'read', { name: 'plc.plant.local', type: 'A', timeout: 1500 });
    assert.deepStrictEqual(a.result.tree[0].points.map((p) => p.value), ['10.0.0.5', '10.0.0.6']);
    const mx = await orchestrator.runVerb(ses.id, 'read', { name: 'plc.plant.local', type: 'MX', timeout: 1500 });
    assert.strictEqual(mx.result.tree[0].points[0].value, '10 mail.plant.local');
    const txt = await orchestrator.runVerb(ses.id, 'read', { name: 'plc.plant.local', type: 'TXT', timeout: 1500 });
    assert.strictEqual(txt.result.tree[0].points[0].value, 'site=plant1');
    // A name with no record of the requested type resolves to zero records.
    const none = await orchestrator.runVerb(ses.id, 'read', { name: 'gw.plant.local', type: 'MX', timeout: 1500 });
    assert.strictEqual(none.result.records, 0);
    dnsSim.close();
  });

  // ---- NTP / SNTP driver against the simulator ----
  console.log('ntp / sntp driver (against simulator)');
  await test('identify decodes stratum / reference / offset from an SNTP reply', async () => {
    const sim = await startNtpSim({ stratum: 1, refId: 'GPS' });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ntp', host: '127.0.0.1', port: sim.port });
    const art = await orchestrator.runVerb(ses.id, 'identify', { timeout: 1500 });
    assert.strictEqual(art.result.stratum, 1);
    assert.strictEqual(art.result.reference_id, 'GPS');
    assert.strictEqual(typeof art.result.offset_ms, 'number');
    assert.ok(art.raw.tx && art.raw.rx, 'expected tx/rx hex');
    sim.close();
  });
  await test('a synchronized server diagnoses healthy', async () => {
    const sim = await startNtpSim({ stratum: 2 });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ntp', host: '127.0.0.1', port: sim.port });
    const art = await orchestrator.diagnose(ses.id, { timeout: 1500 });
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
    sim.close();
  });
  await test('stratum 16 produces the unsynchronized verdict', async () => {
    const sim = await startNtpSim({ stratum: 16 });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ntp', host: '127.0.0.1', port: sim.port });
    const art = await orchestrator.diagnose(ses.id, { timeout: 1500 });
    assert.strictEqual(art.verdicts[0].rule_id, 'unsynchronized');
    assert.strictEqual(art.verdicts[0].severity, 'error');
    sim.close();
  });
  await test('a skewed clock produces the large-offset verdict', async () => {
    const sim = await startNtpSim({ stratum: 2, skewMs: 5000 });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ntp', host: '127.0.0.1', port: sim.port });
    const art = await orchestrator.diagnose(ses.id, { timeout: 1500 });
    assert.strictEqual(art.verdicts[0].rule_id, 'large-offset');
    assert.strictEqual(art.verdicts[0].severity, 'warn');
    sim.close();
  });
  await test('an unreachable time server diagnoses unreachable', async () => {
    const { orchestrator } = makeStack();
    // Bind then close a UDP socket to get a dead port.
    const tmp = (await import('node:dgram')).createSocket('udp4');
    const deadPort = await new Promise((r) => tmp.bind(0, '127.0.0.1', () => { const p = tmp.address().port; tmp.close(() => r(p)); }));
    const ses = orchestrator.openSession({ driverId: 'ntp', host: '127.0.0.1', port: deadPort });
    const art = await orchestrator.diagnose(ses.id, { timeout: 600 });
    assert.strictEqual(art.verdicts[0].rule_id, 'unreachable');
    assert.strictEqual(art.verdicts[0].severity, 'error');
  });

  // ---- HTTP / REST device probe ----
  console.log('http / rest driver (against simulator)');
  {
    const httpSim = await startHttpSim({ firmware: '1.4.2' });
    await test('identify reports status, server and content type', async () => {
      const { orchestrator } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'http', host: '127.0.0.1', port: httpSim.port });
      const art = await orchestrator.runVerb(ses.id, 'identify', { path: '/', timeout: 2000 });
      assert.strictEqual(art.result.status, 200);
      assert.strictEqual(art.result.status_class, '2xx');
      assert.match(art.result.content_type, /application\/json/);
    });
    await test('read decodes a JSON body into a dotted point tree', async () => {
      const { orchestrator } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'http', host: '127.0.0.1', port: httpSim.port });
      const art = await orchestrator.runVerb(ses.id, 'read', { path: '/', timeout: 2000 });
      const refs = art.result.tree[0].points.map((p) => p.ref);
      assert.ok(refs.includes('firmware') && refs.includes('tags.temperature_c'));
      const temp = art.result.tree[0].points.find((p) => p.ref === 'tags.temperature_c');
      assert.strictEqual(temp.value, 42.5);
    });
    await test('a 2xx endpoint diagnoses healthy', async () => {
      const { orchestrator } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'http', host: '127.0.0.1', port: httpSim.port });
      const art = await orchestrator.diagnose(ses.id, { path: '/health', timeout: 2000 });
      assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
    });
    await test('a 500 produces the server-error verdict; 401 the client-error verdict', async () => {
      const { orchestrator } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'http', host: '127.0.0.1', port: httpSim.port });
      const boom = await orchestrator.diagnose(ses.id, { path: '/boom', timeout: 2000 });
      assert.strictEqual(boom.verdicts[0].rule_id, 'server-error');
      assert.strictEqual(boom.verdicts[0].severity, 'error');
      const secure = await orchestrator.diagnose(ses.id, { path: '/secure', timeout: 2000 });
      assert.strictEqual(secure.verdicts[0].rule_id, 'client-error');
    });
    httpSim.close();
    await test('an unreachable endpoint diagnoses unreachable', async () => {
      const { orchestrator } = makeStack();
      const tmp = net.createServer();
      const deadPort = await new Promise((r) => tmp.listen(0, '127.0.0.1', () => { const p = tmp.address().port; tmp.close(() => r(p)); }));
      const ses = orchestrator.openSession({ driverId: 'http', host: '127.0.0.1', port: deadPort });
      const art = await orchestrator.diagnose(ses.id, { path: '/', timeout: 1500 });
      assert.strictEqual(art.verdicts[0].rule_id, 'unreachable');
    });
  }

  // ---- EtherNet/IP driver against the simulator ----
  console.log('ethernet-ip driver (against simulator)');
  const eipSim = await startEipSim({});
  await test('identify decodes the CIP Identity object', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ethernet-ip', host: '127.0.0.1', port: eipSim.port });
    const art = await orchestrator.runVerb(ses.id, 'identify', {});
    assert.strictEqual(art.result.product_name, 'Fieldscope Sim PLC');
    assert.strictEqual(art.result.vendor, 'Rockwell Automation / Allen-Bradley');
    assert.strictEqual(art.result.state, 'Operational');
    assert.ok(art.raw.tx && art.raw.rx, 'expected tx/rx hex in raw');
  });
  await test('connect registers an encapsulation session', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ethernet-ip', host: '127.0.0.1', port: eipSim.port });
    const art = await orchestrator.runVerb(ses.id, 'connect', {});
    assert.strictEqual(art.result.registered, true);
    assert.ok(art.result.session_handle);
  });
  await test('read fetches a CIP Identity attribute via Get_Attribute_Single', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ethernet-ip', host: '127.0.0.1', port: eipSim.port });
    // Attribute 7 = product name.
    const name = await orchestrator.runVerb(ses.id, 'read', { class: 1, instance: 1, attribute: 7 });
    assert.strictEqual(name.result.status, 'success');
    assert.strictEqual(name.result.product_name, 'Fieldscope Sim PLC');
    // Attribute 4 = revision.
    const rev = await orchestrator.runVerb(ses.id, 'read', { class: 1, instance: 1, attribute: 4 });
    assert.strictEqual(rev.result.revision, '2.7');
  });
  await test('reading an unsupported attribute returns the CIP status', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ethernet-ip', host: '127.0.0.1', port: eipSim.port });
    const art = await orchestrator.runVerb(ses.id, 'read', { class: 1, instance: 1, attribute: 99 });
    assert.strictEqual(art.result.status, 'attribute not supported');
  });
  await test('operational device diagnoses healthy', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ethernet-ip', host: '127.0.0.1', port: eipSim.port });
    const art = await orchestrator.diagnose(ses.id);
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
  });
  await test('major-unrecoverable status bit produces the fault verdict', async () => {
    const faultSim = await startEipSim({ status: 0x0800, state: 5 });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ethernet-ip', host: '127.0.0.1', port: faultSim.port });
    const art = await orchestrator.diagnose(ses.id);
    assert.strictEqual(art.verdicts[0].rule_id, 'major-unrecoverable-fault');
    assert.strictEqual(art.verdicts[0].severity, 'error');
    faultSim.server.close();
  });
  await test('standby + unowned produces the keying/config verdict', async () => {
    const standbySim = await startEipSim({ status: 0x0000, state: 2 });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ethernet-ip', host: '127.0.0.1', port: standbySim.port });
    const art = await orchestrator.diagnose(ses.id);
    assert.strictEqual(art.verdicts[0].rule_id, 'standby-unowned');
    standbySim.server.close();
  });
  eipSim.server.close();

  // ---- MQTT driver against a live broker ----
  console.log('mqtt driver (against broker)');
  const broker = await startMqttBroker({});
  await test('open broker diagnoses healthy (CONNACK rc=0)', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'mqtt', host: '127.0.0.1', port: broker.port });
    const art = await orchestrator.diagnose(ses.id);
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
  });
  await test('auth-required broker produces the not-authorized verdict', async () => {
    const authBroker = await startMqttBroker({ username: 'ops', password: 'secret' });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'mqtt', host: '127.0.0.1', port: authBroker.port });
    const art = await orchestrator.diagnose(ses.id);
    assert.strictEqual(art.verdicts[0].rule_id, 'not-authorized');
    assert.strictEqual(art.verdicts[0].severity, 'error');
    await authBroker.close();
  });
  await test('publish goes through the double-gate and read-back verifies retained', async () => {
    const { orchestrator, store } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'mqtt', host: '127.0.0.1', port: broker.port });
    const params = { topic: 'fieldscope/test/x', payload: 'hello-42', qos: '1', retain: 'retained' };
    const prep = await orchestrator.prepareWrite(ses.id, params);
    assert.strictEqual(prep.point, 'fieldscope/test/x');
    assert.strictEqual(prep.proposed_value, 'hello-42');
    await assert.rejects(() => orchestrator.confirmWrite(ses.id, prep.token), /not ARMED/);
    orchestrator.arm(ses.id, 'ARM');
    const prep2 = await orchestrator.prepareWrite(ses.id, params);
    const art = await orchestrator.confirmWrite(ses.id, prep2.token);
    assert.strictEqual(art.result.ack, true);
    assert.strictEqual(art.result.read_back, 'hello-42');
    assert.strictEqual(art.result.verified, true);
    assert.ok(store.listAudit().some((a) => a.action === 'mqtt-publish'));
  });
  await test('browse samples the topic tree and sees the retained topic', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'mqtt', host: '127.0.0.1', port: broker.port });
    const art = await orchestrator.runVerb(ses.id, 'browse', { filter: '#', window_ms: 700 });
    const points = art.result.tree[0].points;
    const hit = points.find((p) => p.ref === 'fieldscope/test/x');
    assert.ok(hit, 'expected the retained topic in the tree');
    assert.strictEqual(hit.value, 'hello-42');
  });
  await broker.close();

  // ---- SNMP driver against a live agent ----
  console.log('snmp driver (against agent)');
  const snmpSim = await startSnmpAgent({
    interfaces: [
      [1, 'eth0 uplink', 1_000_000_000, 1, 1, 0, 0, 0, 0],
      [2, 'eth1 plc', 100_000_000, 1, 1, 3, 917, 0, 12],
    ],
  });
  await test('identify reads the system group', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'snmp', host: '127.0.0.1', port: snmpSim.port });
    const art = await orchestrator.runVerb(ses.id, 'identify', { community: 'public' });
    assert.strictEqual(art.result.name, 'fieldscope-sim-switch');
    assert.ok(art.result.uptime_days > 0);
    // System-group enrichment: sysContact + vendor decoded from sysObjectID.
    assert.strictEqual(art.result.contact, 'fieldscope');
    assert.strictEqual(art.result.enterprise, 99999); // 1.3.6.1.4.1.99999.1
    assert.strictEqual(art.result.vendor, 'enterprise 99999');
  });
  await test('interface error counters produce the flaky-cable verdict', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'snmp', host: '127.0.0.1', port: snmpSim.port });
    const art = await orchestrator.diagnose(ses.id, { community: 'public' });
    assert.strictEqual(art.verdicts[0].rule_id, 'flaky-cable');
    assert.match(art.result.facts.interfaces.worst, /eth1 plc/);
  });
  await test('clean counters diagnose healthy', async () => {
    const cleanSim = await startSnmpAgent({});
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'snmp', host: '127.0.0.1', port: cleanSim.port });
    const art = await orchestrator.diagnose(ses.id, { community: 'public' });
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
    cleanSim.close();
  });
  await test('wrong community string produces the no-response verdict', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'snmp', host: '127.0.0.1', port: snmpSim.port });
    const art = await orchestrator.diagnose(ses.id, { community: 'wrong', timeout: 600 });
    assert.strictEqual(art.verdicts[0].rule_id, 'no-response');
    assert.match(art.verdicts[0].title, /community/);
  });
  snmpSim.close();

  // ---- BACnet/IP driver against the simulator ----
  console.log('bacnet driver (against simulator)');
  const bacSim = await startBacnetSim({ deviceInstance: 260001, vendorId: 36, systemStatus: 'operational' });
  await test('identify decodes I-Am (device instance, vendor, segmentation)', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'bacnet', host: '127.0.0.1', port: bacSim.port });
    const art = await orchestrator.runVerb(ses.id, 'identify', {});
    assert.strictEqual(art.result.device_instance, 260001);
    assert.strictEqual(art.result.vendor, 'Automated Logic (ALC)');
    assert.ok(art.raw.tx && art.raw.rx, 'expected tx/rx hex in raw');
  });
  await test('read system-status returns operational', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'bacnet', host: '127.0.0.1', port: bacSim.port });
    const art = await orchestrator.runVerb(ses.id, 'read', { property: 'system-status' });
    assert.strictEqual(art.result.value, 'operational');
  });
  await test('read vendor-name returns the character string', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'bacnet', host: '127.0.0.1', port: bacSim.port });
    const art = await orchestrator.runVerb(ses.id, 'read', { property: 'vendor-name' });
    assert.strictEqual(art.result.value, 'Automated Logic');
  });
  await test('operational device diagnoses healthy', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'bacnet', host: '127.0.0.1', port: bacSim.port });
    const art = await orchestrator.diagnose(ses.id);
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
  });
  await test('browse enumerates the device object-list', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'bacnet', host: '127.0.0.1', port: bacSim.port });
    const art = await orchestrator.runVerb(ses.id, 'browse', {});
    assert.strictEqual(art.result.objects, 5);
    const names = art.decode.map((o) => o.type_name);
    assert.ok(names.includes('device') && names.includes('analog-input') && names.includes('binary-output'));
    const dev = art.decode.find((o) => o.type_name === 'device');
    assert.strictEqual(dev.instance, 260001);
  });
  await test('non-operational device produces the error verdict', async () => {
    const badSim = await startBacnetSim({ deviceInstance: 260002, vendorId: 5, systemStatus: 'non-operational' });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'bacnet', host: '127.0.0.1', port: badSim.port });
    const art = await orchestrator.diagnose(ses.id);
    assert.strictEqual(art.verdicts[0].rule_id, 'non-operational');
    assert.strictEqual(art.verdicts[0].severity, 'error');
    badSim.close();
  });
  await test('silent address produces the no-iam BBMD verdict', async () => {
    const { orchestrator } = makeStack();
    // Bind a socket and immediately close so the port is almost certainly dead.
    const ses = orchestrator.openSession({ driverId: 'bacnet', host: '127.0.0.1', port: 47999 });
    const art = await orchestrator.diagnose(ses.id, { timeout: 600 });
    assert.strictEqual(art.verdicts[0].rule_id, 'no-iam');
    assert.match(art.verdicts[0].title, /BBMD/);
  });
  bacSim.close();

  // ---- DNP3 driver against the simulator ----
  console.log('dnp3 driver (against simulator)');
  await test('DNP3 CRC matches the opendnp3 reference algorithm', async () => {
    const { dnp3Crc } = await import('../src/drivers/dnp3.js');
    // Independent table-based reference (poly 0xA6BC, final complement).
    const table = [];
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = c & 1 ? (c >>> 1) ^ 0xa6bc : c >>> 1;
      table[i] = c & 0xffff;
    }
    const ref = (buf) => {
      let c = 0;
      for (const b of buf) c = (table[(c ^ b) & 0xff] ^ (c >>> 8)) & 0xffff;
      return (~c) & 0xffff;
    };
    for (const v of [Buffer.from([0x05, 0x64, 0x05, 0xc9, 0x01, 0x00, 0x00, 0x04]), Buffer.from('0123456789')]) {
      assert.strictEqual(dnp3Crc(v), ref(v));
    }
  });
  const dnpSim = await startDnp3Sim({ outstation: 1024, iin1: 0x00, iin2: 0x00 });
  await test('connect confirms the DNP3 link status', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dnp3', host: '127.0.0.1', port: dnpSim.port });
    const art = await orchestrator.runVerb(ses.id, 'connect', { source: 1, destination: 1024 });
    assert.strictEqual(art.result.link_confirmed, true);
    assert.strictEqual(art.result.outstation_address, 1024);
    assert.strictEqual(art.result.crc_ok, true);
  });
  await test('identify decodes the IIN word', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dnp3', host: '127.0.0.1', port: dnpSim.port });
    const art = await orchestrator.runVerb(ses.id, 'identify', { source: 1, destination: 1024 });
    assert.strictEqual(art.result.iin_raw, '0x0000');
    assert.ok(art.raw.tx && art.raw.rx, 'expected tx/rx hex in raw');
  });
  await test('clean IIN diagnoses healthy', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dnp3', host: '127.0.0.1', port: dnpSim.port });
    const art = await orchestrator.diagnose(ses.id, { source: 1, destination: 1024 });
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
  });
  await test('read decodes Class 0 binary + analog input points', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dnp3', host: '127.0.0.1', port: dnpSim.port });
    const art = await orchestrator.runVerb(ses.id, 'read', { source: 1, destination: 1024 });
    assert.strictEqual(art.result.points, 5); // 3 binary + 2 analog
    const bi = art.decode.filter((p) => p.group === 1);
    const ai = art.decode.filter((p) => p.group === 30);
    assert.deepStrictEqual(bi.map((p) => p.value), [1, 0, 1]);
    assert.ok(Math.abs(ai[0].value - 230.4) < 0.01 && Math.abs(ai[1].value - 12.7) < 0.01);
    assert.strictEqual(ai[0].flags.online, true);
  });
  await test('parseDnp3Objects decodes an object block directly', async () => {
    const { parseDnp3Objects } = await import('../src/drivers/dnp3.js');
    // g30 v1 (32-bit analog + flag), qual 0x00, index 5..5, flag online, value 12345.
    const buf = Buffer.from([0x1e, 0x01, 0x00, 0x05, 0x05, 0x01, 0x39, 0x30, 0x00, 0x00]);
    const pts = parseDnp3Objects(buf);
    assert.strictEqual(pts.length, 1);
    assert.strictEqual(pts[0].index, 5);
    assert.strictEqual(pts[0].value, 12345);
  });
  await test('device-restart IIN bit produces the restart verdict', async () => {
    const restartSim = await startDnp3Sim({ outstation: 1025, iin1: 0x80, iin2: 0x00 });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dnp3', host: '127.0.0.1', port: restartSim.port });
    const art = await orchestrator.diagnose(ses.id, { source: 1, destination: 1025 });
    assert.strictEqual(art.verdicts[0].rule_id, 'device-restart');
    restartSim.server.close();
  });
  await test('config-corrupt IIN2 bit produces the error verdict', async () => {
    const badSim = await startDnp3Sim({ outstation: 1026, iin1: 0x00, iin2: 0x20 });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dnp3', host: '127.0.0.1', port: badSim.port });
    const art = await orchestrator.diagnose(ses.id, { source: 1, destination: 1026 });
    assert.strictEqual(art.verdicts[0].rule_id, 'config-corrupt');
    assert.strictEqual(art.verdicts[0].severity, 'error');
    badSim.server.close();
  });
  dnpSim.server.close();

  // ---- IEC 60870-5-104 driver against the simulator ----
  console.log('iec104 driver (against simulator)');
  const iecSim = await startIec104Sim({ commonAddress: 1 });
  await test('APCI/ASDU codec round-trips STARTDT + an I-frame ASDU', async () => {
    const { buildU, buildI, buildInterrogationAsdu, parseApdu, parseAsdu } = await import('../src/drivers/iec104.js');
    const u = parseApdu(buildU(0x07));
    assert.strictEqual(u.format, 'U');
    assert.strictEqual(u.u, 'STARTDT_act');
    const i = parseApdu(buildI(5, 3, buildInterrogationAsdu(7)));
    assert.strictEqual(i.format, 'I');
    assert.strictEqual(i.ns, 5);
    assert.strictEqual(i.nr, 3);
    assert.strictEqual(i.asdu.type_id, 100);
    assert.strictEqual(i.asdu.common_address, 7);
    assert.strictEqual(i.asdu.cot, 6);
  });
  await test('connect confirms the STARTDT handshake', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'iec104', host: '127.0.0.1', port: iecSim.port });
    const art = await orchestrator.runVerb(ses.id, 'connect', { common_address: 1, timeout: 1500 });
    assert.strictEqual(art.result.startdt_confirmed, true);
  });
  await test('read returns the interrogated point list', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'iec104', host: '127.0.0.1', port: iecSim.port });
    const art = await orchestrator.runVerb(ses.id, 'read', { common_address: 1, timeout: 1500 });
    assert.strictEqual(art.result.points, 5); // 3 measured + 1 single-point (breaker) + 1 time-tagged event
    const refs = art.result.tree[0].points.map((p) => p.ref);
    assert.ok(refs.includes('IOA 1001') && refs.includes('IOA 2001'));
  });
  await test('a time-tagged event (M_SP_TB_1) decodes its CP56Time2a timestamp', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'iec104', host: '127.0.0.1', port: iecSim.port });
    const art = await orchestrator.runVerb(ses.id, 'read', { common_address: 1, timeout: 1500 });
    const event = art.decode.find((p) => p.ioa === 2101);
    assert.ok(event, 'expected the time-tagged event at IOA 2101');
    assert.strictEqual(event.time, '2026-08-16 14:30:12.345');
    assert.strictEqual(event.value, 1);
  });
  await test('CP56Time2a codec round-trips through the driver decoder', async () => {
    const { decodeCp56Time2a } = await import('../src/drivers/iec104.js');
    // 2026-08-16 14:30:12.345 → ms 12345 (0x3039 LE), min 30, hr 14, day 16, mon 8, yr 26
    const buf = Buffer.from([0x39, 0x30, 30, 14, 16, 8, 26]);
    const t = decodeCp56Time2a(buf);
    assert.strictEqual(t.time, '2026-08-16 14:30:12.345');
    assert.strictEqual(t.invalid, false);
  });
  await test('single command drives the point through select-before-operate (double-gate)', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'iec104', host: '127.0.0.1', port: iecSim.port });
    orchestrator.arm(ses.id, 'ARM');
    const prep = await orchestrator.prepareWrite(ses.id, { command: 'on', ioa: 2001, common_address: 1, timeout: 1500 });
    assert.strictEqual(prep.current_value, 'OFF (open)'); // breaker starts open
    assert.strictEqual(prep.proposed_value, 'ON (close)');
    const art = await orchestrator.confirmWrite(ses.id, prep.token);
    assert.strictEqual(art.result.selected, true);
    assert.strictEqual(art.result.executed, true);
    assert.strictEqual(art.result.terminated, true);
    assert.strictEqual(art.result.verified, true);
    // Read back: the breaker (IOA 2001) is now closed (value 1).
    const rb = await orchestrator.runVerb(ses.id, 'read', { common_address: 1, timeout: 1500 });
    const breaker = rb.result.tree[0].points.find((p) => p.ref === 'IOA 2001');
    assert.strictEqual(String(breaker.value), '1');
  });
  await test('a station that rejects SELECT fails the command safely', async () => {
    const noSim = await startIec104Sim({ commandNegative: true });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'iec104', host: '127.0.0.1', port: noSim.port });
    orchestrator.arm(ses.id, 'ARM');
    const prep = await orchestrator.prepareWrite(ses.id, { command: 'on', ioa: 2001, common_address: 1, timeout: 1200 });
    const art = await orchestrator.confirmWrite(ses.id, prep.token);
    assert.strictEqual(art.result.selected, false);
    assert.strictEqual(art.result.verified, false);
    noSim.close();
  });
  await test('healthy station diagnoses confirmed', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'iec104', host: '127.0.0.1', port: iecSim.port });
    const art = await orchestrator.diagnose(ses.id, { common_address: 1, timeout: 1500 });
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
  });
  await test('wrong common address produces the COT-46 verdict', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'iec104', host: '127.0.0.1', port: iecSim.port });
    const art = await orchestrator.diagnose(ses.id, { common_address: 99, timeout: 1500 });
    assert.strictEqual(art.verdicts[0].rule_id, 'unknown-common-address');
    assert.strictEqual(art.verdicts[0].severity, 'error');
  });
  await test('a station that never confirms STARTDT produces the silent-link verdict', async () => {
    const silentSim = await startIec104Sim({ startdt: false });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'iec104', host: '127.0.0.1', port: silentSim.port });
    const art = await orchestrator.diagnose(ses.id, { common_address: 1, timeout: 1000 });
    assert.strictEqual(art.verdicts[0].rule_id, 'no-startdt');
    silentSim.close();
  });
  await test('a negative GI confirm produces the gi-rejected verdict', async () => {
    const negSim = await startIec104Sim({ giNegative: true });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'iec104', host: '127.0.0.1', port: negSim.port });
    const art = await orchestrator.diagnose(ses.id, { common_address: 1, timeout: 1500 });
    assert.strictEqual(art.verdicts[0].rule_id, 'gi-rejected');
    negSim.close();
  });
  iecSim.close();

  // ---- S7comm driver against the simulator ----
  console.log('s7comm driver (against simulator)');
  const s7Sim = await startS7Sim({ acceptRack: 0, acceptSlot: 2, refuseWrongSlot: true });
  await test('connect completes COTP + S7 setup at the right rack/slot', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 's7comm', host: '127.0.0.1', port: s7Sim.port });
    const art = await orchestrator.runVerb(ses.id, 'connect', { rack: 0, slot: 2 });
    assert.strictEqual(art.result.cotp_confirmed, true);
    assert.strictEqual(art.result.s7_setup, true);
    assert.strictEqual(art.result.negotiated_pdu, 480);
  });
  await test('identify reads the module order number and firmware from SZL', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 's7comm', host: '127.0.0.1', port: s7Sim.port });
    const art = await orchestrator.runVerb(ses.id, 'identify', { rack: 0, slot: 2 });
    assert.strictEqual(art.result.order_number, '6ES7 315-2EH14-0AB0');
    assert.strictEqual(art.result.firmware, '3.2');
    assert.ok(art.raw.tx && art.raw.rx, 'expected COTP tx/rx hex in raw');
  });
  await test('correct rack/slot diagnoses healthy', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 's7comm', host: '127.0.0.1', port: s7Sim.port });
    const art = await orchestrator.diagnose(ses.id, { rack: 0, slot: 2 });
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
  });
  await test('read fetches DB bytes via ReadVar and interprets them', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 's7comm', host: '127.0.0.1', port: s7Sim.port });
    // DB1.DBB0, 8 bytes, as uint16 → [100, 200, then the float bytes as two words].
    const u16 = await orchestrator.runVerb(ses.id, 'read', { rack: 0, slot: 2, area: 'DB', db: 1, start: 0, count: 4, format: 'uint16' });
    assert.strictEqual(u16.result.status, 'success');
    assert.deepStrictEqual(u16.result.values, [100, 200]);
    assert.strictEqual(u16.result.address, 'DB1.DBB0');
    // Rendered as a byte-addressed value table (uint16 strides two bytes).
    assert.deepStrictEqual(u16.result.tree[0].points.map((p) => p.ref), ['DB1.DBB0', 'DB1.DBB2']);
    // The float at byte 4.
    const f = await orchestrator.runVerb(ses.id, 'read', { rack: 0, slot: 2, area: 'DB', db: 1, start: 4, count: 4, format: 'float32' });
    assert.ok(Math.abs(f.result.values[0] - 50.24) < 0.01, `got ${f.result.values[0]}`);
  });
  await test('reading a non-existent DB returns the S7 return code', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 's7comm', host: '127.0.0.1', port: s7Sim.port });
    const art = await orchestrator.runVerb(ses.id, 'read', { rack: 0, slot: 2, area: 'DB', db: 99, start: 0, count: 2 });
    assert.strictEqual(art.result.status, 'object does not exist');
  });
  await test('wrong rack/slot produces the COTP-refused verdict', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 's7comm', host: '127.0.0.1', port: s7Sim.port });
    const art = await orchestrator.diagnose(ses.id, { rack: 0, slot: 1, timeout: 1000 });
    // The sim drops the connection on a wrong TSAP; the driver reports COTP not
    // confirmed (or a transport error) — both resolve to an actionable verdict.
    assert.ok(['cotp-refused', 'port-closed'].includes(art.verdicts[0].rule_id));
  });
  s7Sim.server.close();

  // ---- Sparkplug B driver against a broker + edge node ----
  console.log('sparkplug driver (against broker + edge node)');
  await test('protobuf codec round-trips seq and metrics', async () => {
    const { encodePayload, decodePayload } = await import('../src/drivers/sparkplug.js');
    const enc = encodePayload({ seq: 200, timestamp: 5, metrics: [{ name: 'Temperature', alias: 1, datatype: 9, intValue: 72 }] });
    const dec = decodePayload(enc);
    assert.strictEqual(dec.seq, 200);
    assert.strictEqual(dec.metrics.length, 1);
    assert.strictEqual(dec.metrics[0].name, 'Temperature');
    assert.strictEqual(dec.metrics[0].alias, 1);
    assert.strictEqual(dec.metrics[0].value, 72); // int_value decoded
  });
  const spBroker = await startMqttBroker({});
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await test('healthy namespace: birth + contiguous seq diagnoses healthy', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'sparkplug', host: '127.0.0.1', port: spBroker.port });
    const p = orchestrator.diagnose(ses.id, { window_ms: 1200 });
    await sleep(200);
    const node = startSparkplugNode({ brokerPort: spBroker.port, group: 'PlantA', node: 'N1', intervalMs: 80 });
    const art = await p;
    await node.stop();
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
  });
  await test('a dropped sequence number produces the sequence-gap verdict', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'sparkplug', host: '127.0.0.1', port: spBroker.port });
    const p = orchestrator.diagnose(ses.id, { window_ms: 1400 });
    await sleep(200);
    const node = startSparkplugNode({ brokerPort: spBroker.port, group: 'PlantB', node: 'N2', intervalMs: 70, gapAfter: 3 });
    const art = await p;
    await node.stop();
    assert.strictEqual(art.verdicts[0].rule_id, 'sequence-gap');
    assert.ok(art.result.facts.sparkplug.total_gaps > 0);
  });
  await test('an NDEATH produces the node-death verdict', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'sparkplug', host: '127.0.0.1', port: spBroker.port });
    const p = orchestrator.diagnose(ses.id, { window_ms: 1400 });
    await sleep(200);
    const node = startSparkplugNode({ brokerPort: spBroker.port, group: 'PlantC', node: 'N3', intervalMs: 70, emitDeathAfter: 4 });
    const art = await p;
    await node.stop();
    assert.strictEqual(art.verdicts[0].rule_id, 'node-death');
  });
  await test('read resolves live metric values (aliases resolved from births)', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'sparkplug', host: '127.0.0.1', port: spBroker.port });
    const p = orchestrator.runVerb(ses.id, 'read', { group: 'PlantR', window_ms: 1200 });
    await sleep(200);
    const node = startSparkplugNode({ brokerPort: spBroker.port, group: 'PlantR', node: 'NR', intervalMs: 80 });
    const art = await p;
    await node.stop();
    const area = art.result.tree.find((a) => a.area.includes('PlantR/NR'));
    assert.ok(area, 'expected the PlantR/NR node with metrics');
    const byName = Object.fromEntries(area.points.map((pt) => [pt.ref, pt.value]));
    assert.strictEqual(byName.Pressure, 30); // from the birth
    assert.strictEqual(byName.RunState, 1);
    assert.ok(Number(byName.Temperature) >= 72); // alias 1, updated by NDATA
  });
  await test('browse renders the node tree with lifecycle state', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'sparkplug', host: '127.0.0.1', port: spBroker.port });
    const p = orchestrator.runVerb(ses.id, 'browse', { window_ms: 1000 });
    await sleep(150);
    const node = startSparkplugNode({ brokerPort: spBroker.port, group: 'PlantD', node: 'N4', intervalMs: 80 });
    const art = await p;
    await node.stop();
    const points = art.result.tree[0].points;
    assert.ok(points.some((pt) => pt.ref === 'PlantD/N4'));
  });
  await spBroker.close();

  // ---- OPC UA driver against the simulator ----
  console.log('opcua driver (against simulator)');
  const uaSim = await startOpcuaSim({});
  await test('connect completes the UACP Hello/Ack handshake', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port: uaSim.port });
    const art = await orchestrator.runVerb(ses.id, 'connect', {});
    assert.strictEqual(art.result.handshake, 'acknowledged');
    assert.ok(art.raw.tx && art.raw.rx, 'expected tx/rx hex in raw');
  });
  await test('identify surfaces the negotiated transport limits', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port: uaSim.port });
    const art = await orchestrator.runVerb(ses.id, 'identify', {});
    assert.strictEqual(art.result.acknowledged, true);
    assert.strictEqual(art.result.receive_buffer, 65536);
    assert.strictEqual(art.result.max_chunk_count, 64);
  });
  await test('acknowledged handshake diagnoses healthy', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port: uaSim.port });
    const art = await orchestrator.diagnose(ses.id);
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
  });
  await test('rejected endpoint URL produces the endpoint-url-invalid verdict', async () => {
    const badSim = await startOpcuaSim({ rejectEndpoint: true, errorCode: 0x80830000 });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port: badSim.port });
    const art = await orchestrator.diagnose(ses.id, { endpoint_url: 'opc.tcp://wrong-host/UA' });
    assert.strictEqual(art.verdicts[0].rule_id, 'endpoint-url-invalid');
    assert.strictEqual(art.verdicts[0].severity, 'error');
    badSim.server.close();
  });
  await test('browse opens a secure channel and enumerates GetEndpoints', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port: uaSim.port });
    const art = await orchestrator.runVerb(ses.id, 'browse', {});
    assert.strictEqual(art.result.endpoints, 3);
    assert.strictEqual(art.result.secured, 2);
    assert.strictEqual(art.result.unsecured, 1);
    // Endpoints share a URL. Each needs its own ref, or baselines merge them.
    assert.strictEqual(new Set(art.result.tree.flatMap((a) => a.points.map((p) => p.ref))).size, 3);
    // One unsecured (None) group and one secured group, each with a policy type.
    const areas = art.result.tree.map((a) => a.area);
    assert.ok(areas.some((a) => a.startsWith('No security')));
    assert.ok(areas.some((a) => a.startsWith('Secured')));
    const policies = art.result.tree.flatMap((a) => a.points.map((p) => p.type));
    assert.ok(policies.includes('None') && policies.includes('Basic256Sha256'));
    // A None endpoint alongside secured ones raises the security verdict.
    assert.strictEqual(art.verdicts?.[0]?.rule_id, 'unsecured-endpoint-offered');
    assert.strictEqual(art.verdicts[0].severity, 'warn');
  });
  await test('opcua read finds the variables and shows their values', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port: uaSim.port });
    const read = (params) => orchestrator.runVerb(ses.id, 'read', params);
    const all = await read({});
    assert.strictEqual(all.error, null);
    assert.deepStrictEqual(all.result.tree.map((a) => [a.area, a.points.map((p) => [p.name, p.value, p.type])]), [
      ['Boiler', [['Temperature', 81.25, 'Double'], ['Running', true, 'Boolean'], ['Recipe', 'Steam, 6 bar', 'String']]],
      ['Boiler / Burner', [['Setpoints', '[70, 80, 90]', 'Double[3]'], ['FlameSensor', 'Bad_SensorFailure', '']]],
    ]);
    assert.match(all.result.note, /1 of 5 could not be read/);
    const one = await read({ node: 'ns=2;s=Boiler.Temperature' });
    assert.deepStrictEqual(one.result.tree[0].points.map((p) => p.value), [81.25]);
    const few = await read({ max_points: 2 });
    assert.strictEqual(few.result.points, 2);
    assert.match(few.result.note, /Only the first 2/);
    assert.match((await read({ node: 'ns=2;s=Missing' })).error, /Bad_NodeIdUnknown/);
    assert.match((await read({ node: 'Boiler' })).error, /is not a node ID/);
    assert.strictEqual(uaSim.stats.sessions, 0, 'every session must be closed');
  });
  await test('opcua explains refused sign-ins and never exposes a password', async () => {
    const locked = await startOpcuaSim({ username: 'ops' });
    const { orchestrator } = makeStack();
    const open = (settings) => orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port: locked.port, settings }).id;
    assert.match((await orchestrator.runVerb(open(), 'read', {})).error, /requires a user name/);
    assert.strictEqual((await orchestrator.diagnose(open())).verdicts[0].rule_id, 'sign-in-refused');
    // Its unencrypted endpoint cannot protect the password, so it is not sent there.
    const user = { username: 'ops', password: 'secret' };
    const plain = await orchestrator.runVerb(open({ ...user, security: 'none' }), 'read', {});
    assert.match(plain.error, /will not send/);
    // Automatic uses the encrypted endpoint instead.
    const auto = await orchestrator.runVerb(open(user), 'read', {});
    assert.strictEqual(auto.error, null);
    assert.match(auto.result.connection, /^encrypted with Basic256Sha256/);
    assert.match((await orchestrator.runVerb(open({ ...user, password: 'wrong' }), 'read', {})).error, /refused the sign-in/);
    locked.server.close();
  });
  await test('opcua reads over an encrypted connection once the server trusts Fieldscope', async () => {
    const { thumbprint, clientIdentity } = await import('../src/drivers/opcua-security.js');
    let trusted = null;
    const sim = await startOpcuaSim({ securedOnly: true, trust: (cert) => thumbprint(cert) === trusted });
    const { orchestrator } = makeStack();
    const open = (settings) => orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port: sim.port, settings }).id;
    const refused = await orchestrator.runVerb(open(), 'read', {});
    trusted = /thumbprint ([0-9A-F]{40})/.exec(refused.error)[1];
    assert.strictEqual(refused.result.client_certificate, '/api/opcua/certificate');
    assert.strictEqual((await clientIdentity(process.env.FIELDSCOPE_DATA)).thumbprint, trusted);
    const read = await orchestrator.runVerb(open(), 'read', {});
    assert.strictEqual(read.error, null);
    assert.strictEqual(read.result.points, 5);
    assert.doesNotMatch(JSON.stringify(read.raw), new RegExp(Buffer.from('Temperature').toString('hex')), 'names must not be readable on the wire');
    assert.match((await orchestrator.runVerb(open({ security: 'none' }), 'read', {})).error, /does not offer an unencrypted connection/);
    trusted = null;
    assert.strictEqual((await orchestrator.diagnose(open())).verdicts[0].rule_id, 'certificate-not-trusted');
    assert.strictEqual(sim.stats.sessions, 0);
    sim.server.close();
  });
  await test('opcua stops before signing in when a server certificate changes', async () => {
    const { createCertificate } = await import('../src/drivers/opcua-security.js');
    const { KnownServers } = await import('../src/drivers/opcua-known-servers.js');
    const other = await createCertificate({ name: 'other', uri: 'urn:other', host: 'other' });
    const first = await startOpcuaSim({ username: 'ops', securedOnly: true });
    const { port } = first;
    const { orchestrator } = makeStack();
    const settings = { username: 'ops', password: 'secret' };
    const ses = orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port, settings }).id;
    const read = () => orchestrator.runVerb(ses, 'read', {});
    const stop = (sim) => new Promise((r) => { sim.server.close(r); });
    assert.strictEqual((await read()).error, null);
    assert.strictEqual((await read()).error, null);
    await stop(first);

    // Another device at the same address.
    const second = await startOpcuaSim({ port, username: 'ops', securedOnly: true, identity: other });
    const refused = await read();
    assert.match(refused.error, /has changed/);
    assert.strictEqual((await orchestrator.diagnose(ses)).verdicts[0].rule_id, 'server-certificate-changed');
    assert.strictEqual(second.stats.signIns, 0);
    const known = new KnownServers(process.env.FIELDSCOPE_DATA);
    assert.throws(() => known.accept({ ...refused.result.certificate_change, fingerprint: 'x' }), /required/);
    known.accept(refused.result.certificate_change);
    assert.strictEqual((await read()).error, null);
    await stop(second);

    // It announces the known certificate, then slips in its own for the password.
    const genuine = { ...other };
    const swap = (await createCertificate({ name: 'third', uri: 'urn:third', host: 'third' })).certificate;
    const third = await startOpcuaSim({ port, username: 'ops', identity: genuine, swapCertificate: swap });
    assert.match((await read()).error, /has changed/);
    assert.strictEqual(third.stats.signIns, 0);
    await stop(third);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldscope-known-'));
    fs.writeFileSync(path.join(dir, 'opcua-servers.json'), '{');
    assert.throws(() => new KnownServers(dir).changed('a:1', swap), /cannot be read/);
  });
  await test('opcua encryption rejects tampered messages and survives every key size', async () => {
    const sec = await import('../src/drivers/opcua-security.js');
    const plain = Buffer.from('sequence and body');
    const nonces = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
    const [small, large] = await Promise.all([2048, 3072].map((bits) => sec.createCertificate({ name: 'x', uri: 'urn:x', host: 'x', bits })));
    for (const name of Object.keys(sec.POLICIES)) {
      const policyUri = sec.POLICY + name;
      for (const [from, to] of [[small, large], [large, small]]) {
        const message = sec.sealOpen({ policyUri, plain, certificate: from.certificate, privateKey: from.privateKey, peerCertificate: to.certificate });
        assert.strictEqual(message.readUInt32LE(4), message.length);
        const offset = 12 + 4 + policyUri.length + 4 + from.certificate.length + 4 + 20;
        const open = (m) => sec.unsealOpen({ policyUri, message: m, offset, privateKey: to.privateKey, peerCertificate: from.certificate });
        assert.ok(open(message).equals(plain));
        const altered = Buffer.from(message); altered[9] ^= 1;
        assert.throws(() => open(altered), /could not be verified/);
      }
      for (const encrypted of [true, false]) {
        const keys = sec.deriveKeys(policyUri, ...nonces);
        const message = sec.seal({ type: 'MSGF', head: Buffer.alloc(8), plain, keys, encrypted });
        assert.ok(sec.unseal({ message, offset: 16, keys, encrypted }).equals(plain));
        const altered = Buffer.from(message); altered[20] ^= 1;
        assert.throws(() => sec.unseal({ message: altered, offset: 16, keys, encrypted }), /could not be verified/);
      }
    }
  });
  await test('opcua survives malformed and truncated server messages', async () => {
    const { Reader, UaError, messageComplete, statusText } = await import('../src/drivers/opcua-client.js');
    assert.throws(() => new Reader(Buffer.from('ffffff7f', 'hex')).array((r) => r.u8()), UaError);
    assert.throws(() => new Reader(Buffer.from([1, 2])).u32(), UaError);
    assert.throws(() => new Reader(Buffer.alloc(200, 24)).variant(), UaError); // endlessly nested
    assert.strictEqual(messageComplete(Buffer.from('4d53474600000000', 'hex')), true); // size 0 must not loop
    assert.strictEqual(statusText(0x807d0000), 'Bad_TcpServerTooBusy');
    const net = await import('node:net');
    const junk = net.createServer((c) => { c.on('error', () => {}); c.once('data', () => c.end('HTTP/1.1 400 Bad Request\r\n\r\n')); });
    await new Promise((r) => junk.listen(0, '127.0.0.1', r));
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'opcua', host: '127.0.0.1', port: junk.address().port });
    assert.match((await orchestrator.runVerb(ses.id, 'read', {})).error, /did not answer as an OPC UA server/);
    junk.close();
  });
  await test('opcua security rules classify endpoint security correctly', async () => {
    const { rules } = makeStack();
    const only = rules.evaluate('opcua', { getendpoints: { ok: true, secured: 0, unsecured: 2 } });
    assert.strictEqual(only[0].rule_id, 'only-unsecured-endpoints');
    assert.strictEqual(only[0].severity, 'error');
    const mixed = rules.evaluate('opcua', { getendpoints: { ok: true, secured: 1, unsecured: 1 } });
    assert.strictEqual(mixed[0].rule_id, 'unsecured-endpoint-offered');
    const secure = rules.evaluate('opcua', { getendpoints: { ok: true, secured: 2, unsecured: 0 } });
    assert.strictEqual(secure[0].rule_id, 'all-endpoints-secured');
    assert.strictEqual(secure[0].severity, 'ok');
    // The handshake-only diagnose (no getendpoints facts) must NOT match these.
    const handshake = rules.evaluate('opcua', { transport: { tcp_connect: 'success' }, uacp: { ack: true } });
    assert.strictEqual(handshake[0].rule_id, 'healthy');
  });
  uaSim.server.close();

  // ---- CoAP driver against the simulator ----
  console.log('coap driver (against simulator)');
  {
    const coapSim = await startCoapSim({});
    await test('identify GETs /.well-known/core and counts resources', async () => {
      const { orchestrator } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'coap', host: '127.0.0.1', port: coapSim.port });
      const art = await orchestrator.runVerb(ses.id, 'identify', { timeout: 1500 });
      assert.strictEqual(art.result.code, '2.05');
      assert.strictEqual(art.result.resources, 3);
      assert.ok(art.raw.tx && art.raw.rx, 'expected tx/rx hex');
    });
    await test('browse enumerates the CoRE Link Format resource tree', async () => {
      const { orchestrator } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'coap', host: '127.0.0.1', port: coapSim.port });
      const art = await orchestrator.runVerb(ses.id, 'browse', { timeout: 1500 });
      const refs = art.result.tree[0].points.map((p) => p.ref);
      assert.deepStrictEqual(refs, ['/sensors/temp', '/sensors/humidity', '/actuators/led']);
      const temp = art.result.tree[0].points.find((p) => p.ref === '/sensors/temp');
      assert.strictEqual(temp.type, 'temperature');
    });
    await test('read returns a resource payload; a missing path is 4.04', async () => {
      const { orchestrator } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'coap', host: '127.0.0.1', port: coapSim.port });
      const ok = await orchestrator.runVerb(ses.id, 'read', { path: '/sensors/temp', timeout: 1500 });
      assert.strictEqual(ok.result.code, '2.05');
      assert.strictEqual(ok.result.payload, '22.4');
      const miss = await orchestrator.runVerb(ses.id, 'read', { path: '/nope', timeout: 1500 });
      assert.strictEqual(miss.result.code, '4.04');
    });
    await test('a 2.05 response diagnoses healthy; a dead port is unreachable', async () => {
      const { orchestrator } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'coap', host: '127.0.0.1', port: coapSim.port });
      const good = await orchestrator.diagnose(ses.id, { timeout: 1500 });
      assert.strictEqual(good.verdicts[0].rule_id, 'healthy');
      const tmp = (await import('node:dgram')).createSocket('udp4');
      const deadPort = await new Promise((r) => tmp.bind(0, '127.0.0.1', () => { const p = tmp.address().port; tmp.close(() => r(p)); }));
      const dead = orchestrator.openSession({ driverId: 'coap', host: '127.0.0.1', port: deadPort });
      const bad = await orchestrator.diagnose(dead.id, { timeout: 600 });
      assert.strictEqual(bad.verdicts[0].rule_id, 'unreachable');
    });
    coapSim.close();
  }

  // ---- IP Scanner (TCP host/port discovery) ----
  console.log('ip scanner (discovery)');
  // Two ad-hoc TCP services on ephemeral ports: one open, plus a known-closed one.
  const svcA = net.createServer((s) => s.on('error', () => {}));
  const svcB = net.createServer((s) => s.on('error', () => {}));
  await new Promise((r) => svcA.listen(0, '127.0.0.1', r));
  await new Promise((r) => svcB.listen(0, '127.0.0.1', r));
  const pA = svcA.address().port;
  const pB = svcB.address().port;
  await test('connect reports an open port', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ipscan', host: '127.0.0.1' });
    const art = await orchestrator.runVerb(ses.id, 'connect', { port: pA, timeout: 800 });
    assert.strictEqual(art.result.state, 'open');
  });
  await test('browse scans a range and finds the open ports', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ipscan', host: '127.0.0.1' });
    const lo = Math.min(pA, pB);
    const hi = Math.max(pA, pB);
    const art = await orchestrator.runVerb(ses.id, 'browse', { start: lo, end: hi, timeout: 300 });
    const refs = art.result.tree[0].points.map((p) => p.ref);
    assert.ok(refs.includes(`${pA}/tcp`) && refs.includes(`${pB}/tcp`));
  });
  await test('a refused port reads as closed and host as up', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ipscan', host: '127.0.0.1' });
    // Bind then immediately close so the port is refused (host still up).
    const tmp = net.createServer();
    const closedPort = await new Promise((r) => tmp.listen(0, '127.0.0.1', () => { const p = tmp.address().port; tmp.close(() => r(p)); }));
    const art = await orchestrator.runVerb(ses.id, 'connect', { port: closedPort, timeout: 800 });
    assert.strictEqual(art.result.state, 'closed');
  });
  await test('CIDR sweep finds the loopback host up', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'ipscan', host: '127.0.0.1' });
    const art = await orchestrator.runVerb(ses.id, 'read', { cidr: '127.0.0.1/32', port: pA, timeout: 500 });
    assert.strictEqual(art.result.hosts_up, 1);
  });
  svcA.close();
  svcB.close();

  // ---- DHCP / BOOTP ----
  console.log('dhcp / bootp (discovery)');
  const dhcpSim = await startDhcpSim({});
  await test('identify decodes a DHCP OFFER (ip, subnet, router, lease)', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dhcp', host: '127.0.0.1' });
    const art = await orchestrator.runVerb(ses.id, 'identify', { server: '127.0.0.1', server_port: dhcpSim.port, client_port: 0, window_ms: 900 });
    assert.strictEqual(art.result.first_offer.your_ip, '10.10.0.50');
    assert.strictEqual(art.result.first_offer.options.subnet_mask, '255.255.255.0');
    assert.strictEqual(art.result.first_offer.options.lease_seconds, 86400);
  });
  await test('single server diagnoses healthy', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dhcp', host: '127.0.0.1' });
    const art = await orchestrator.diagnose(ses.id, { server: '127.0.0.1', server_port: dhcpSim.port, client_port: 0, window_ms: 900 });
    assert.strictEqual(art.verdicts[0].rule_id, 'healthy');
  });
  await test('two servers answering produces the rogue-server verdict', async () => {
    const rogueSim = await startDhcpSim({
      offers: [
        { yourIp: '10.10.0.50', serverId: '10.10.0.1', subnet: '255.255.255.0', router: '10.10.0.1', dns: '10.10.0.1', lease: 86400 },
        { yourIp: '192.168.1.77', serverId: '192.168.1.1', subnet: '255.255.255.0', router: '192.168.1.1', dns: '8.8.8.8', lease: 600 },
      ],
    });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dhcp', host: '127.0.0.1' });
    const art = await orchestrator.diagnose(ses.id, { server: '127.0.0.1', server_port: rogueSim.port, client_port: 0, window_ms: 1000 });
    assert.strictEqual(art.verdicts[0].rule_id, 'rogue-server');
    assert.strictEqual(art.verdicts[0].severity, 'error');
    rogueSim.close();
  });
  await test('assign runs DISCOVER→REQUEST→ACK and reads back the leased IP (double-gate)', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dhcp', host: '127.0.0.1' });
    orchestrator.arm(ses.id, 'ARM');
    const wp = { mac: 'aa:bb:cc:11:22:33', requested_ip: '10.10.0.50', server: '127.0.0.1', server_port: dhcpSim.port, client_port: 0, window_ms: 900 };
    const prep = await orchestrator.prepareWrite(ses.id, wp);
    assert.strictEqual(prep.proposed_value, '10.10.0.50');
    const art = await orchestrator.confirmWrite(ses.id, prep.token);
    assert.strictEqual(art.result.ack, true);
    assert.strictEqual(art.result.read_back, '10.10.0.50');
    assert.strictEqual(art.result.verified, true);
    assert.strictEqual(art.result.mac, 'aa:bb:cc:11:22:33');
  });
  await test('classic BOOTP assigns a MAC its address in one request/reply', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'dhcp', host: '127.0.0.1' });
    orchestrator.arm(ses.id, 'ARM');
    const wp = { mode: 'bootp', mac: 'de:ad:be:ef:00:01', server: '127.0.0.1', server_port: dhcpSim.port, client_port: 0, window_ms: 900 };
    const prep = await orchestrator.prepareWrite(ses.id, wp);
    const art = await orchestrator.confirmWrite(ses.id, prep.token);
    assert.strictEqual(art.result.mode, 'bootp');
    assert.strictEqual(art.result.ack, true); // BOOTREPLY
    assert.strictEqual(art.result.read_back, '10.10.0.50');
    assert.strictEqual(art.result.lease_seconds, null); // BOOTP has no lease
  });
  dhcpSim.close();

  // ---- PROFINET DCP / LLDP ----
  console.log('profinet-dcp (discovery)');
  const dcpSim = await startProfinetDcpSim({});
  await test('identify decodes device station name / IP / vendor / role', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'profinet-dcp', host: '127.0.0.1' });
    const art = await orchestrator.runVerb(ses.id, 'identify', { responder: '127.0.0.1', responder_port: dcpSim.port, window_ms: 900 });
    assert.strictEqual(art.result.devices, 3);
    const plc = art.decode.find((d) => d.name_of_station === 'plc-line3');
    assert.strictEqual(plc.ip, '192.168.0.10');
    assert.strictEqual(plc.role, 'IO-Controller');
  });
  await test('healthy segment diagnoses devices-found', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'profinet-dcp', host: '127.0.0.1' });
    const art = await orchestrator.diagnose(ses.id, { responder: '127.0.0.1', responder_port: dcpSim.port, window_ms: 900 });
    assert.strictEqual(art.verdicts[0].rule_id, 'devices-found');
  });
  await test('duplicate station name produces the error verdict', async () => {
    const dupSim = await startProfinetDcpSim({
      devices: [
        { name: 'io-station-1', ip: '192.168.0.20', vendor: 'Siemens, ET200SP', role: 0x01 },
        { name: 'io-station-1', ip: '192.168.0.21', vendor: 'Siemens, ET200SP', role: 0x01 },
      ],
    });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'profinet-dcp', host: '127.0.0.1' });
    const art = await orchestrator.diagnose(ses.id, { responder: '127.0.0.1', responder_port: dupSim.port, window_ms: 900 });
    assert.strictEqual(art.verdicts[0].rule_id, 'duplicate-name');
    assert.strictEqual(art.verdicts[0].severity, 'error');
    dupSim.close();
  });
  await test('unconfigured IP (0.0.0.0) produces the commissioning verdict', async () => {
    const newSim = await startProfinetDcpSim({
      devices: [{ name: 'fresh-device', ip: '0.0.0.0', vendor: 'Siemens, ET200SP', role: 0x01 }],
    });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'profinet-dcp', host: '127.0.0.1' });
    const art = await orchestrator.diagnose(ses.id, { responder: '127.0.0.1', responder_port: newSim.port, window_ms: 900 });
    assert.strictEqual(art.verdicts[0].rule_id, 'unconfigured-ip');
    newSim.close();
  });
  await test('browse builds a physical port topology from LLDP (which port cables to what)', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'profinet-dcp', host: '127.0.0.1' });
    const art = await orchestrator.runVerb(ses.id, 'browse', { responder: '127.0.0.1', responder_port: dcpSim.port, window_ms: 900 });
    const t = art.result.topology;
    assert.strictEqual(t.kind, 'physical');
    // The PLC's X1 P2 carries a device, exposed as a linked port on the node.
    const plc = t.nodes.find((n) => n.label === 'plc-line3');
    assert.strictEqual(plc.kind, 'controller');
    assert.ok(plc.ports.some((p) => p.name === 'X1 P2' && p.linked));
    // The line PLC—dev1—dev2 collapses to two deduped port-to-port cables.
    assert.strictEqual(t.links.length, 2);
    const cable = t.links.find((l) => [l.a.station, l.b.station].sort().join() === ['io-station-1', 'plc-line3'].sort().join());
    assert.ok(cable, 'expected a plc-line3 ↔ io-station-1 cable');
    const ports = [cable.a.port, cable.b.port].sort();
    assert.deepStrictEqual(ports, ['X1 P1', 'X1 P2']);
  });
  await test('logical fallback when no LLDP neighbours are present', async () => {
    const flatSim = await startProfinetDcpSim({
      devices: [{ name: 'lonely-dev', ip: '10.0.0.5', subnet: '255.255.255.0', vendor: 'Acme', role: 0x01 }], // no ports
    });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'profinet-dcp', host: '127.0.0.1' });
    const art = await orchestrator.runVerb(ses.id, 'browse', { responder: '127.0.0.1', responder_port: flatSim.port, window_ms: 700 });
    assert.strictEqual(art.result.topology.kind, 'logical');
    assert.ok(art.result.topology.nodes.some((n) => n.kind === 'segment'));
    flatSim.close();
  });
  await test('DCP Set assigns IP / subnet / gateway (through the double-gate, with read-back)', async () => {
    const cfgSim = await startProfinetDcpSim({
      devices: [{ name: 'fresh-device', ip: '0.0.0.0', subnet: '0.0.0.0', gateway: '0.0.0.0', vendor: 'Siemens, ET200SP', role: 0x01 }],
    });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'profinet-dcp', host: '127.0.0.1' });
    orchestrator.arm(ses.id, 'ARM');
    const wp = { operation: 'set-ip', target: 'fresh-device', ip: '192.168.10.5', subnet: '255.255.255.0', gateway: '192.168.10.1', responder: '127.0.0.1', responder_port: cfgSim.port, window_ms: 900 };
    const prep = await orchestrator.prepareWrite(ses.id, wp);
    assert.strictEqual(prep.current_value, '(unconfigured)');
    const art = await orchestrator.confirmWrite(ses.id, prep.token);
    assert.strictEqual(art.result.ack, true);
    assert.strictEqual(art.result.read_back, '192.168.10.5');
    assert.strictEqual(art.result.verified, true);
    cfgSim.close();
  });
  await test('DCP Set renames a station (NameOfStation)', async () => {
    const cfgSim = await startProfinetDcpSim({
      devices: [{ name: 'old-name', ip: '192.168.0.30', subnet: '255.255.255.0', gateway: '192.168.0.1', vendor: 'Siemens, ET200SP', role: 0x01 }],
    });
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'profinet-dcp', host: '127.0.0.1' });
    const ctx = { host: '127.0.0.1', armed: true, params: { operation: 'set-name', target: 'old-name', new_name: 'press-42', responder: '127.0.0.1', responder_port: cfgSim.port, window_ms: 900 } };
    const out = await profinetDcp.verbs.write(ctx);
    assert.strictEqual(out.artifact.result.ack, true);
    assert.strictEqual(out.artifact.result.read_back, 'press-42');
    assert.strictEqual(out.artifact.result.verified, true);
    cfgSim.close();
  });
  await test('DCP Set refuses to compose a frame when not ARMED', async () => {
    await assert.rejects(
      () => profinetDcp.verbs.write({ host: '127.0.0.1', armed: false, params: { operation: 'set-name', target: 'x', new_name: 'y' } }),
      /not ARMED/,
    );
  });
  dcpSim.close();

  // ---- config backup & drift detection ----
  console.log('config backup (drift detection)');
  {
    const bakSim = await startModbusSim({});
    await test('normalizeSnapshot flattens identity + tree points into a sorted list', async () => {
      const { normalizeSnapshot } = await import('../src/backup/backup.js');
      const snap = normalizeSnapshot([
        { verb: 'identify', result: { unit_id: 1, rtt_ms: 4.2, modbus_responding: true } },
        { verb: 'browse', result: { tree: [{ area: 'holding', points: [{ ref: 'holding:1', value: 1001, type: 'uint16' }, { ref: 'holding:0', value: 1000, type: 'uint16' }] }] } },
      ]);
      // rtt_ms and modbus_responding are transient — excluded; identity kept.
      assert.ok(snap.points.some((p) => p.key === 'identity/unit_id'));
      assert.ok(!snap.points.some((p) => p.point === 'rtt_ms'));
      // Sorted by key (stable diff).
      const keys = snap.points.map((p) => p.key);
      assert.deepStrictEqual(keys, [...keys].sort());
    });
    await test('captureConfig stores a named baseline of the readable config', async () => {
      const { captureConfig } = await import('../src/backup/backup.js');
      const { orchestrator, store } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: bakSim.port, unitId: 1 });
      const { backup } = await captureConfig(orchestrator, store, ses.id, { name: 'commissioned' });
      assert.strictEqual(backup.name, 'commissioned');
      assert.ok(backup.point_count > 0, 'expected captured points');
      assert.deepStrictEqual(store.getBackup(backup.id).snapshot.points, backup.snapshot.points);
      assert.ok(store.listBackups().some((b) => b.id === backup.id));
    });
    await test('a register write shows up as drift against the baseline', async () => {
      const { captureConfig, diffSnapshots } = await import('../src/backup/backup.js');
      const { orchestrator, store } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: bakSim.port, unitId: 1 });
      const base = (await captureConfig(orchestrator, store, ses.id, { name: 'baseline' })).backup;
      // Change holding[0] through the double-gate.
      orchestrator.arm(ses.id, 'ARM');
      const prep = await orchestrator.prepareWrite(ses.id, { area: 'holding', address: 0, value: 4242 });
      await orchestrator.confirmWrite(ses.id, prep.token);
      const after = (await captureConfig(orchestrator, store, ses.id, { name: 'after-change' })).backup;
      const drift = diffSnapshots(base.snapshot, after.snapshot);
      assert.strictEqual(drift.severity, 'warn');
      const changed = drift.rows.find((r) => r.status === 'changed');
      assert.ok(changed, 'expected a changed point');
      assert.strictEqual(Number(changed.after), 4242);
      assert.ok(drift.summary.changed >= 1);
    });
    await test('re-capturing an unchanged device reports no drift', async () => {
      const { captureConfig, diffSnapshots } = await import('../src/backup/backup.js');
      const { orchestrator, store } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: bakSim.port, unitId: 1 });
      const a = (await captureConfig(orchestrator, store, ses.id, { name: 'a' })).backup;
      const b = (await captureConfig(orchestrator, store, ses.id, { name: 'b' })).backup;
      const drift = diffSnapshots(a.snapshot, b.snapshot);
      assert.strictEqual(drift.severity, 'ok');
      assert.strictEqual(drift.summary.drifted, 0);
    });
    await test('recheckBaseline re-opens the device target and reports live drift', async () => {
      const { captureConfig, recheckBaseline } = await import('../src/backup/backup.js');
      const { orchestrator, store } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: bakSim.port, unitId: 1 });
      const base = (await captureConfig(orchestrator, store, ses.id, { name: 'baseline' })).backup;
      // Clean recheck: no session needed, opens its own from the stored address.
      const clean = await recheckBaseline(orchestrator, store, base.id);
      assert.strictEqual(clean.severity, 'ok');
      // Drift a register, then recheck again.
      orchestrator.arm(ses.id, 'ARM');
      const prep = await orchestrator.prepareWrite(ses.id, { area: 'holding', address: 0, value: 7777 });
      await orchestrator.confirmWrite(ses.id, prep.token);
      const drifted = await recheckBaseline(orchestrator, store, base.id);
      assert.strictEqual(drifted.severity, 'warn');
      assert.ok(drifted.summary.drifted >= 1);
      // keep:false must not leave the transient recheck snapshot behind.
      assert.strictEqual(store.listBackups().filter((b) => b.id !== base.id).length, 0);
    });
    await test('DriftWatcher emits a drift event on its immediate first tick', async () => {
      const { captureConfig, DriftWatcher } = await import('../src/backup/backup.js');
      const { orchestrator, store } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: bakSim.port, unitId: 1 });
      const base = (await captureConfig(orchestrator, store, ses.id, { name: 'watched' })).backup;
      const events = [];
      const watcher = new DriftWatcher({ orchestrator, store, emit: (e, p) => events.push({ e, p }) });
      const result = await watcher.tick(base.id); // deterministic single tick
      watcher.stopAll();
      assert.strictEqual(result.severity, 'ok');
      assert.ok(events.some((x) => x.e === 'drift' && x.p.baselineId === base.id));
    });
    await test('an unreachable device is an error, not a baseline and not drift', async () => {
      const { captureConfig, recheckBaseline } = await import('../src/backup/backup.js');
      const { orchestrator, store } = makeStack();
      const sim = await startModbusSim({ port: 0 });
      const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port });
      const base = (await captureConfig(orchestrator, store, ses.id, { name: 'before' })).backup;
      await new Promise((r) => { sim.server.close(r); sim.server.closeAllConnections?.(); });
      await assert.rejects(recheckBaseline(orchestrator, store, base.id), /nothing could be read.*ECONNREFUSED/);
      await assert.rejects(captureConfig(orchestrator, store, ses.id, { name: 'offline' }), /nothing could be read/);
      assert.strictEqual(store.listBackups().length, 1);
    });
    await test('points behind a failed read are "unread", not removed or added', async () => {
      const { normalizeSnapshot, diffSnapshots } = await import('../src/backup/backup.js');
      const id = { verb: 'identify', result: { model: 'X1' } };
      const tree = (error) => ({ verb: 'browse', result: { tree: [{ area: 'coils', points: [{ ref: '0', value: 1 }] }, error ? { area: 'holding', error } : { area: 'holding', points: [{ ref: '0', value: 5 }] }] } });
      const good = normalizeSnapshot([id, tree()]);
      for (const bad of [normalizeSnapshot([id, tree('ETIMEDOUT')]), normalizeSnapshot([id, { verb: 'browse', error: 'ETIMEDOUT' }])]) {
        for (const [a, b] of [[good, bad], [bad, good]]) {
          const d = diffSnapshots(a, b);
          assert.strictEqual(d.summary.drifted, 0);
          assert.ok(d.summary.unread >= 1);
          assert.strictEqual(d.severity, 'warn');
        }
      }
    });
    await test('connection settings reach every verb, and a baseline remembers them', async () => {
      const { captureConfig, recheckBaseline } = await import('../src/backup/backup.js');
      const { orchestrator, store } = makeStack();
      const sim = await startS7Sim({ acceptRack: 0, acceptSlot: 2, refuseWrongSlot: true });
      try {
        const open = (settings) => orchestrator.openSession({ driverId: 's7comm', host: '127.0.0.1', port: sim.port, settings });
        const ses = open({ rack: 0, slot: '2' });
        assert.strictEqual((await orchestrator.runVerb(ses.id, 'identify', {})).error, null);
        assert.strictEqual((await orchestrator.diagnose(ses.id, {})).verdicts[0].severity, 'ok');
        // A value given for one call still wins.
        assert.strictEqual((await orchestrator.diagnose(ses.id, { slot: 1 })).verdicts[0].severity, 'error');
        const base = (await captureConfig(orchestrator, store, ses.id, {})).backup;
        assert.deepStrictEqual(base.connection.settings, { rack: 0, slot: 2 });
        assert.strictEqual((await recheckBaseline(orchestrator, store, base.id)).severity, 'ok');
        assert.throws(() => open({ slot: 99 }), /slot/);
        assert.throws(() => open({ nonsense: 1 }), /no connection setting/);
      } finally { sim.server.close(); }
    });
    await test('a baseline never stores the login; recheck takes it from an open session', async () => {
      const { captureConfig, recheckBaseline, DriftWatcher } = await import('../src/backup/backup.js');
      const { orchestrator, store } = makeStack();
      const broker = await startMqttBroker({ username: 'ops', password: 'hunter2' });
      try {
        const target = { driverId: 'mqtt', host: '127.0.0.1', port: broker.port, settings: { username: 'ops', password: 'hunter2' } };
        const ses = orchestrator.openSession(target);
        const base = (await captureConfig(orchestrator, store, ses.id, {})).backup;
        assert.doesNotMatch(JSON.stringify(base), /hunter2/);
        assert.deepStrictEqual(base.connection.needs, ['password']);
        assert.strictEqual((await recheckBaseline(orchestrator, store, base.id)).severity, 'ok');
        // Let the watch's own first check finish: its session holds the login too.
        let firstCheck;
        const checked = new Promise((r) => { firstCheck = r; });
        const watcher = new DriftWatcher({ orchestrator, store, emit: () => firstCheck() });
        watcher.start(base.id, 300);
        await checked;
        orchestrator.closeSession(ses.id);
        await assert.rejects(recheckBaseline(orchestrator, store, base.id), /password is not stored/);
        // The watch keeps the login it started with.
        assert.strictEqual((await watcher.tick(base.id))?.severity, 'ok');
        watcher.stopAll();
      } finally { await broker.close?.(); broker.server?.close?.(); }
    });
    await test('a 0.1.0 evidence database opens and keeps its baselines', async () => {
      const { EvidenceStore } = await import('../src/evidence/store.js');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldscope-old-'));
      const old = new EvidenceStore({ dir });
      const b = old.saveBackup({ driver_id: 'icmp', name: 'old', address: 'h', snapshot: { points: [] } });
      old.db.exec('ALTER TABLE backup DROP COLUMN connection');
      old.db.close();
      const now = new EvidenceStore({ dir });
      assert.strictEqual(now.getBackup(b.id).name, 'old');
      assert.strictEqual(now.getBackup(b.id).connection, null);
      now.db.close();
    });
    await test('export → import round-trips a baseline snapshot', async () => {
      const { captureConfig } = await import('../src/backup/backup.js');
      const { orchestrator, store } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: bakSim.port, unitId: 1 });
      const base = (await captureConfig(orchestrator, store, ses.id, { name: 'exportme' })).backup;
      // Simulate the export doc, then import it as a new baseline.
      const doc = { fieldscope_backup: 1, name: base.name, driver_id: base.driver_id, address: base.address, snapshot: base.snapshot };
      const imported = store.saveBackup({ driver_id: doc.driver_id, name: `${doc.name} (imported)`, address: doc.address, snapshot: doc.snapshot });
      assert.deepStrictEqual(imported.snapshot.points, base.snapshot.points);
      assert.strictEqual(imported.point_count, base.point_count);
    });
    await test('modbus browse honors an interpretation format (float32 strides two registers)', async () => {
      const { orchestrator } = makeStack();
      const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: bakSim.port, unitId: 1 });
      const art = await orchestrator.runVerb(ses.id, 'browse', { format: 'float32' });
      const holding = art.result.tree.find((t) => t.area === 'holding');
      assert.strictEqual(holding.points[0].type, 'float32');
      // Two registers per value → refs stride by 2.
      assert.deepStrictEqual(holding.points.slice(0, 2).map((p) => p.ref), ['holding:0', 'holding:2']);
      // Bit areas keep bool regardless of format.
      const coils = art.result.tree.find((t) => t.area === 'coils');
      assert.strictEqual(coils.points[0].type, 'bool');
    });
    bakSim.server.close();
  }

  // ---- monitor summary verdicts ----
  console.log('monitor summary (verdicts)');
  await test('monitor rulepack classifies loss / jitter / down', async () => {
    const { rules } = makeStack();
    assert.strictEqual(rules.evaluate('monitor', { monitor: { up: false, loss_pct: 100 } })[0].rule_id, 'link-down');
    assert.strictEqual(rules.evaluate('monitor', { monitor: { up: true, loss_pct: 12, jitter_ms: 3 } })[0].rule_id, 'intermittent-loss');
    assert.strictEqual(rules.evaluate('monitor', { monitor: { up: true, loss_pct: 0, jitter_ms: 120 } })[0].rule_id, 'high-jitter');
    assert.strictEqual(rules.evaluate('monitor', { monitor: { up: true, loss_pct: 0, jitter_ms: 5 } })[0].rule_id, 'stable');
  });
  await test('stopping a healthy monitor stores a stable-link summary artifact', async () => {
    const { orchestrator, store } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    const mon = orchestrator.startMonitor(ses.id, { cadence: 250 });
    await new Promise((r) => setTimeout(r, 700));
    const stop = orchestrator.stopMonitor(mon.monitorId);
    assert.ok(stop.summary.samples >= 2, 'expected multiple samples');
    assert.strictEqual(stop.summary.loss_pct, 0);
    assert.strictEqual(stop.verdicts[0].rule_id, 'stable');
    // Landed in the session timeline as a monitor artifact with its verdict.
    const arts = store.listArtifacts(ses.id);
    const summary = arts.find((a) => a.verb === 'monitor');
    assert.ok(summary && summary.verdicts[0].severity === 'ok');
  });
  await test('stopping a monitor on a dead port stores a link-down verdict', async () => {
    const { orchestrator } = makeStack();
    // A refused TCP port: bind then close so connects fail immediately.
    const tmp = net.createServer();
    const deadPort = await new Promise((r) => tmp.listen(0, '127.0.0.1', () => { const p = tmp.address().port; tmp.close(() => r(p)); }));
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: deadPort, unitId: 1 });
    const mon = orchestrator.startMonitor(ses.id, { cadence: 250 });
    await new Promise((r) => setTimeout(r, 700));
    const stop = orchestrator.stopMonitor(mon.monitorId);
    assert.strictEqual(stop.summary.loss_pct, 100);
    assert.strictEqual(stop.verdicts[0].rule_id, 'link-down');
    assert.strictEqual(stop.verdicts[0].severity, 'error');
  });

  // ---- commissioning report (§12 phase 8) ----
  console.log('commissioning report');
  await test('report renders findings, timeline, and audit with redaction', async () => {
    const { renderSessionReport, redact } = await import('../src/report/report.js');
    const { orchestrator, store } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    await orchestrator.diagnose(ses.id);
    await orchestrator.runVerb(ses.id, 'read', { area: 'holding', address: 0, count: 3 }); // → inventory
    orchestrator.arm(ses.id, 'ARM');
    const prep = await orchestrator.prepareWrite(ses.id, { area: 'holding', address: 3, value: 77 });
    await orchestrator.confirmWrite(ses.id, prep.token);
    const html = renderSessionReport({
      session: store.getSession(ses.id),
      artifacts: store.listArtifacts(ses.id),
      audit: store.listAudit(),
    });
    assert.match(html, /Fieldscope commissioning report/);
    assert.match(html, /Modbus responding normally/); // verdict made it in
    assert.match(html, /Point &amp; object inventory/); // inventory section present
    assert.match(html, /holding:0/); // an enumerated point made it into the inventory
    assert.match(html, /modbus-write/); // audit trail made it in
    // credential redaction
    const red = redact({ params: { community: 'private', password: 'hunter2', address: 3 } });
    assert.strictEqual(red.params.community, '•••redacted•••');
    assert.strictEqual(red.params.password, '•••redacted•••');
    assert.strictEqual(red.params.address, 3);
    assert.ok(!html.includes('hunter2'));
  });
  await test('inventory CSV export lists enumerated points with a header row', async () => {
    const { toInventoryCsv } = await import('../src/report/report.js');
    const { orchestrator, store } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1 });
    await orchestrator.runVerb(ses.id, 'read', { area: 'holding', address: 0, count: 3 });
    const csv = toInventoryCsv(store.getSession(ses.id), store.listArtifacts(ses.id));
    const lines = csv.trim().split('\r\n');
    assert.strictEqual(lines[0], 'artifact,verb,area,point,value,type,name');
    assert.ok(lines.some((l) => l.includes('holding:0') && l.includes(',1000,')));
    assert.strictEqual(lines.length, 4); // header + 3 registers
  });

  // ---- HTTP API: the real server process, so route wiring is covered too ----
  console.log('http api');
  await test('evidence routes the UI loads on open all resolve', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldscope-http-'));
    const probe = net.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => probe.once('listening', r));
    const { port } = probe.address();
    await new Promise((r) => probe.close(r));
    const entry = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'index.js');
    const child = spawn(process.execPath, [entry], { env: { ...process.env, PORT: String(port), FIELDSCOPE_DATA: dir }, stdio: 'ignore' });
    try {
      const base = `http://127.0.0.1:${port}/api`;
      for (let i = 0; ; i++) {
        if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break;
        if (i > 100) throw new Error('server did not start');
        await new Promise((r) => setTimeout(r, 50));
      }
      for (const route of ['sessions', 'audit', 'backups', 'backups/watches']) {
        assert.strictEqual((await fetch(`${base}/${route}`)).status, 200, `GET /${route}`);
      }
      const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
      const a = await post('/backups/import', { snapshot: { points: [{ key: 'x', point: 'x', value: 1 }] } });
      const b = await post('/backups/import', { snapshot: { points: [{ key: 'x', point: 'x', value: 2 }] } });
      const diff = await fetch(`${base}/backups/diff?a=${a.id}&b=${b.id}`).then((r) => r.json());
      assert.strictEqual(diff.summary?.changed, 1);
    } finally {
      child.kill();
    }
  });
  await test('diagnose exposes the addressing and credentials it needs', () => {
    // The UI can only send what the manifest declares. Without these, a device
    // on a non-default address gets a false fault verdict.
    const { registry } = makeStack();
    const need = {
      s7comm: ['rack', 'slot'], dnp3: ['source', 'destination'], mqtt: ['username', 'password'],
      snmp: ['community'], iec104: ['common_address'], opcua: ['endpoint_url'], sparkplug: ['username', 'password'],
    };
    for (const [id, keys] of Object.entries(need)) {
      for (const verb of ['monitor', 'diagnose']) {
        for (const k of keys) assert.ok(registry.manifest(id).params[verb]?.[k], `${id}.${verb} is missing "${k}"`);
      }
    }
  });
  await test('release versions follow the last release', async () => {
    const { nextVersion, stamp } = await import('../../scripts/release-version.mjs');
    const next = (o) => nextVersion({ packageVersion: '0.1.0', ...o });
    assert.strictEqual(next({}), '0.1.0');
    assert.strictEqual(next({ tags: ['main', 'v0.1.0'] }), '0.1.1');
    assert.strictEqual(next({ tags: ['v0.1.9', 'v0.1.10', 'v0.1.2'] }), '0.1.11');
    assert.strictEqual(next({ tags: ['v0.1.3'], bump: 'minor' }), '0.2.0');
    assert.strictEqual(next({ tags: ['v0.1.3'], bump: 'major' }), '1.0.0');
    assert.strictEqual(next({ tags: ['v0.1.3'], packageVersion: '0.5.0' }), '0.5.0');
    assert.strictEqual(next({ tags: ['v0.1.0', 'v0.1.1'], headTags: ['v0.1.1'] }), '0.1.1');
    assert.throws(() => stamp('nonsense', os.tmpdir()), /not a version/);
  });
  await test('ping output is read correctly on Windows in any language, and on macOS', async () => {
    const { parseWindows, parseUnix, pingArgs } = await import('../src/drivers/icmp.js');
    const summary = '\r\n    Minimum = 10ms, Maximum = 14ms, Mittelwert = 12ms\r\n';
    const german = `Antwort von 10.0.0.5: Bytes=32 Zeit=12ms TTL=64\r\nZeit\u00fcberschreitung der Anforderung.\r\nAntwort von 10.0.0.5: Bytes=32 Zeit<1ms TTL=64\r\nZeit\u00fcberschreitung der Anforderung.\r\n    Pakete: Gesendet = 4, Empfangen = 2, Verloren = 2${summary}`;
    const de = parseWindows(german, 4);
    assert.deepStrictEqual([de.transmitted, de.received, de.loss, de.times], [4, 2, 0.5, [12, 1]]);
    // French puts a space before "ms".
    assert.strictEqual(parseWindows('R\u00e9ponse de 10.0.0.5 : octets=32 temps=12 ms TTL=128', 1).received, 1);
    assert.strictEqual(parseWindows(`Reply from fe80::1: time<1ms \r\nReply from fe80::1: time=3ms \r\n${summary}`, 2).received, 2);
    // Windows counts this reply from a router as "Received".
    assert.strictEqual(parseWindows('Reply from 10.0.0.1: Destination host unreachable.\r\n    Packets: Sent = 1, Received = 1, Lost = 0 (0% loss),', 1).received, 0);
    const mac = parseUnix('64 bytes from 10.0.0.5: icmp_seq=0 ttl=64 time=1.234 ms\n\n4 packets transmitted, 1 packets received, 75.0% packet loss');
    assert.deepStrictEqual([mac.transmitted, mac.received, mac.loss], [4, 1, 0.75]);
    assert.ok(pingArgs('darwin', 'h', 4).includes('-t') && !pingArgs('darwin', 'h', 4).includes('-w'));
    assert.ok(!pingArgs('linux', 'h', 4).includes('-t'));
  });
  await test('ping reports an unknown name as such, and never passes it as an option', async () => {
    const { orchestrator } = makeStack();
    for (const host of ['no-such-host.invalid', '-f']) {
      const ses = orchestrator.openSession({ driverId: 'icmp', host });
      await assert.rejects(orchestrator.diagnose(ses.id, {}), /no address found/);
    }
  });
  await test('a missing ping binary is an error, not a host-unreachable verdict', async () => {
    const { orchestrator } = makeStack();
    const ses = orchestrator.openSession({ driverId: 'icmp', host: '127.0.0.1' });
    const PATH = process.env.PATH;
    process.env.PATH = '';
    try {
      await assert.rejects(orchestrator.diagnose(ses.id), /not installed/);
    } finally {
      process.env.PATH = PATH;
    }
  });

  // ---- network exposure: bind address, Host and Origin checks ----
  console.log('network exposure');
  for (const [label, env] of [['by default', {}], ['with an empty HOST', { HOST: '' }]]) {
    await test(`${label} the server is reachable on 127.0.0.1 only, without a warning`, async () => {
      const srv = await startServer(env);
      try {
        assert.strictEqual((await request(srv.port)).status, 200);
        for (const addr of nonDefaultAddresses()) {
          assert.strictEqual(await canConnect(addr, srv.port), false, `reachable on ${addr}`);
        }
        assert.doesNotMatch(srv.log(), /WARNING/);
      } finally { await srv.stop(); }
    });
  }
  await test('HOST=0.0.0.0 listens on every interface and logs a warning', async () => {
    const srv = await startServer({ HOST: '0.0.0.0' });
    try {
      for (const addr of nonDefaultAddresses()) {
        assert.strictEqual(await canConnect(addr, srv.port), true, `not reachable on ${addr}`);
      }
      assert.match(srv.log(), /WARNING.*0\.0\.0\.0/);
      assert.match(srv.log(), /no login/);
    } finally { await srv.stop(); }
  });
  await test('loopback addresses are recognised in every form', async () => {
    const { isLoopbackAddress } = await import('../src/http/access.js');
    for (const a of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) assert.strictEqual(isLoopbackAddress(a), true, a);
    for (const a of ['0.0.0.0', '::', '192.168.1.5', '::ffff:10.0.0.1', '10.127.0.1']) assert.strictEqual(isLoopbackAddress(a), false, a);
  });

  const local = await startServer();
  const own = `localhost:${local.port}`;
  const socketPoll = '/socket.io/?EIO=4&transport=polling';
  try {
    await test('REST refuses other web origins before the request takes effect', async () => {
      const target = JSON.stringify({ name: 'evil', driver_id: 'modbus-tcp', address: '10.0.0.1:502' });
      for (const origin of ['http://evil.example', 'null', 'http://localhost:9999', `http://evil.example:${local.port}`]) {
        const res = await request(local.port, { method: 'POST', url: '/api/targets', headers: { Host: own, Origin: origin, 'Content-Type': 'application/json' }, body: target });
        assert.strictEqual(res.status, 403, origin);
        assert.strictEqual(res.headers['access-control-allow-origin'], undefined);
      }
      const list = await request(local.port, { url: '/api/targets', headers: { Host: own } });
      assert.deepStrictEqual(JSON.parse(list.text).targets, []);
    });
    await test('REST accepts its own page and clients that send no Origin', async () => {
      for (const headers of [{ Host: own, Origin: `http://${own}` }, { Host: own }, { Host: `[::1]:${local.port}` }]) {
        assert.strictEqual((await request(local.port, { method: 'POST', url: '/api/rulepacks/reload', headers })).status, 200);
      }
    });
    await test('Socket.IO refuses other web origins on polling and WebSocket', async () => {
      const headers = { Host: own, Origin: 'http://evil.example' };
      const poll = await request(local.port, { url: socketPoll, headers });
      assert.strictEqual(poll.status, 403);
      assert.strictEqual(poll.headers['access-control-allow-origin'], undefined);
      assert.notStrictEqual((await wsUpgrade(local.port, headers)).status, 101);
    });
    await test('Socket.IO accepts its own page on polling and WebSocket', async () => {
      const headers = { Host: own, Origin: `http://${own}` };
      assert.strictEqual((await request(local.port, { url: socketPoll, headers })).status, 200);
      assert.strictEqual((await wsUpgrade(local.port, headers)).status, 101);
    });
    // DNS rebinding: the attacker's own name resolves to 127.0.0.1, so Origin
    // and Host agree and only the unknown name gives it away.
    await test('a rebound host name is refused on REST and Socket.IO', async () => {
      const evil = `evil.example:${local.port}`;
      const headers = { Host: evil, Origin: `http://${evil}` };
      assert.strictEqual((await request(local.port, { headers })).status, 403);
      assert.strictEqual((await request(local.port, { headers: { Host: evil } })).status, 403);
      assert.strictEqual((await request(local.port, { url: socketPoll, headers })).status, 403);
      assert.notStrictEqual((await wsUpgrade(local.port, headers)).status, 101);
    });
  } finally { await local.stop(); }

  await test('FIELDSCOPE_ALLOWED_HOSTS admits the named hosts only', async () => {
    const srv = await startServer({ FIELDSCOPE_ALLOWED_HOSTS: 'Bench-PC, scope.example' });
    try {
      const status = async (headers) => (await request(srv.port, { headers })).status;
      assert.strictEqual(await status({ Host: `bench-pc:${srv.port}`, Origin: `http://bench-pc:${srv.port}` }), 200);
      // Reverse proxies often rewrite Host to the upstream address.
      assert.strictEqual(await status({ Host: `127.0.0.1:${srv.port}`, Origin: 'https://scope.example' }), 200);
      assert.strictEqual(await status({ Host: `127.0.0.1:${srv.port}`, Origin: 'https://scope.example:8443' }), 403);
      assert.strictEqual(await status({ Host: 'other.example' }), 403);
    } finally { await srv.stop(); }
  });
  await test('Docker image binds all interfaces; Compose publishes on loopback only', () => {
    const root = path.join(TEST_DIR, '..', '..');
    const runtime = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8').split(/^FROM /m).pop();
    assert.match(runtime, /^(ENV)?\s+HOST=0\.0\.0\.0\b/m);
    const compose = yaml.load(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'));
    assert.deepStrictEqual(compose.services.fieldscope.ports, ['127.0.0.1:25100:25100']);
  });

  await test('an unreachable device is never reported as an open port', async () => {
    const { tcpConnect, failureFacts } = await import('../src/transport/transport.js');
    const err = await tcpConnect('192.0.2.1', 502, 50).then(() => null, (e) => e); // reserved, never answers
    assert.strictEqual(failureFacts(err).transport.tcp_connect, 'fail');
    const { orchestrator } = makeStack();
    for (const driverId of ['modbus-tcp', 'dnp3', 'iec104', 's7comm', 'ethernet-ip', 'opcua', 'http']) {
      const ses = orchestrator.openSession({ driverId, host: '192.0.2.1' });
      const a = await orchestrator.diagnose(ses.id, { timeout: 500 });
      assert.match(a.verdicts[0]?.rule_id || 'none', /port-closed|refused|unreachable/, driverId);
    }
  });

  await test('another service on the port is reported as such, not as device data', async () => {
    const page = 'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n';
    const other = net.createServer((s) => { s.on('error', () => {}); s.once('data', () => s.write(page)); });
    const echo = net.createServer((s) => { s.on('error', () => {}); s.pipe(s); });
    const hangup = net.createServer((s) => { s.on('error', () => {}); s.end(); });
    const listen = (srv) => new Promise((r) => { srv.listen(0, '127.0.0.1', () => r(srv.address().port)); });
    const ports = { other: await listen(other), echo: await listen(echo), hangup: await listen(hangup) };
    const { orchestrator } = makeStack();
    const verdict = async (driverId, port, verb = 'diagnose') => {
      const ses = orchestrator.openSession({ driverId, host: '127.0.0.1', port }).id;
      return verb === 'diagnose' ? orchestrator.diagnose(ses, { timeout: 500 }) : orchestrator.runVerb(ses, verb, {});
    };
    try {
      for (const driverId of ['modbus-tcp', 'dnp3', 's7comm']) {
        assert.strictEqual((await verdict(driverId, ports.other)).verdicts[0].rule_id, 'wrong-protocol', driverId);
      }
      for (const port of [ports.other, ports.echo]) {
        const read = await verdict('modbus-tcp', port, 'read');
        assert.match(read.error, /not valid/);
        assert.ok(!read.result?.values);
      }
      assert.strictEqual((await verdict('modbus-tcp', ports.hangup)).verdicts[0].rule_id, 'connection-closed');
    } finally { other.close(); echo.close(); hangup.close(); }

    const udp = dgram.createSocket('udp4');
    await new Promise((r) => { udp.bind(0, '127.0.0.1', r); });
    udp.on('message', (_m, from) => udp.send(page, from.port, from.address));
    try {
      for (const driverId of ['coap', 'ntp', 'snmp']) {
        assert.strictEqual((await verdict(driverId, udp.address().port)).verdicts[0].rule_id, 'wrong-protocol', driverId);
      }
      assert.strictEqual((await verdict('bacnet', udp.address().port)).verdicts[0].rule_id, 'not-iam');
    } finally { udp.close(); }
  });

  await test('malformed SNMP replies are rejected before decoding', async () => {
    const { checkResponse } = await import('../src/drivers/snmp-packet.js');
    const packet = (varbind) => {
      const tlv = (tag, ...parts) => { const b = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag, b.length]), b]); };
      const int = tlv(2, Buffer.from([1]));
      return tlv(0x30, int, tlv(4, Buffer.from('public')), tlv(0xa2, int, int, int, tlv(0x30, tlv(0x30, Buffer.from(varbind, 'hex')))));
    };
    assert.strictEqual(checkResponse(packet('06022b060500')).lastOid, '2b06');
    // An OID longer than the packet makes net-snmp loop forever.
    for (const bad of ['067f2b060500', '06022b06067f2b', '06022b060501aa', '06000500', '06022b06']) {
      assert.strictEqual(checkResponse(packet(bad)), null, bad);
    }
    const whole = packet('06022b060500');
    for (let i = 0; i < whole.length; i++) assert.strictEqual(checkResponse(whole.subarray(0, i)), null);
  });

  await test('an HTTP reply that stalls or never ends still finishes', async () => {
    const stall = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Length': 100 }); res.write('part'); });
    const stream = http.createServer((_req, res) => {
      res.writeHead(200);
      const t = setInterval(() => res.write('frame'), 20);
      res.on('close', () => clearInterval(t));
    });
    const { orchestrator } = makeStack();
    const run = async (srv) => {
      await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
      const ses = orchestrator.openSession({ driverId: 'http', host: '127.0.0.1', port: srv.address().port }).id;
      try { return (await orchestrator.diagnose(ses, { timeout: 200 })).verdicts[0].rule_id; } finally { srv.closeAllConnections(); srv.close(); }
    };
    assert.strictEqual(await run(stall), 'no-response');
    assert.strictEqual(await run(stream), 'healthy');
  });

  sim.server.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
