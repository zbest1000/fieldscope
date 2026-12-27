// Minimal OPC UA server simulator for tests and the sim lab. Speaks the UACP
// Hello/Acknowledge handshake and can be told to reject the endpoint URL with a
// UACP Error, so the driver's ack and protocol-error verdicts run end-to-end.
//
// It also answers a SecurityPolicy-None OpenSecureChannel (OPN) and a
// GetEndpoints service call (MSG) with a small endpoint list — one unsecured
// (None) endpoint and one secured (Basic256Sha256 / SignAndEncrypt) — so the
// driver's `browse` verb can enumerate real EndpointDescriptions.
//
// Clients can also sign in and read the small address space in NODES. Browse
// returns two references at a time and responses are split into chunks, so the
// client's paging and reassembly are exercised.

import net from 'node:net';
import crypto from 'node:crypto';
import { Reader, array, bytes, f64, encodeNodeId, typeId } from '../src/drivers/opcua-client.js';
import {
  POLICIES, policyName, createCertificate, decrypt, deriveKeys, publicKeyOf, seal, sealOpen, sign, unseal, unsealOpen, verify,
} from '../src/drivers/opcua-security.js';

const SEC_POLICY_NONE = 'http://opcfoundation.org/UA/SecurityPolicy#None';
const SEC_POLICY_B256 = 'http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256';
const TRANSPORT_URI = 'http://opcfoundation.org/UA-Profile/Transport/uatcp-uasc-uabinary';

// One certificate for every simulated server; making the key takes a moment.
let identity;

export async function startOpcuaSim({ port = 0, rejectEndpoint = false, errorCode = 0x80830000, serverName = 'Fieldscope OPC UA Sim', username = null, password = 'secret', securedOnly = false, trust = () => true, identity: ownIdentity = null, swapCertificate = null } = {}) {
  identity ??= createCertificate({ name: 'Fieldscope OPC UA Sim', uri: 'urn:fieldscope:sim', host: 'localhost' });
  const own = ownIdentity || await identity;
  const stats = { sessions: 0, signIns: 0 };
  const server = net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8) {
        const size = pending.readUInt32LE(4);
        if (pending.length < size) break;
        handle(pending.subarray(0, size), socket);
        pending = pending.subarray(size);
      }
    });
    socket.on('error', () => {});
  });

  function handle(frame, socket) {
    const type = frame.toString('latin1', 0, 3);
    if (type === 'HEL') {
      if (rejectEndpoint) socket.write(buildError(errorCode, 'The server does not recognize the endpoint URL.'));
      else socket.write(buildAck());
      return;
    }
    if (type === 'OPN') { socket.write(openChannel(frame, socket)); return; }
    if (type === 'MSG') { socket.write(service(frame, socket)); return; }
  }

  function openChannel(frame, socket) {
    const r = new Reader(frame, 12);
    const policyUri = r.str();
    if (policyUri === SEC_POLICY_NONE) return buildOpn();
    const peerCertificate = Buffer.from(r.bytes());
    r.bytes();
    if (!trust(peerCertificate)) return buildError(0x80130000, null);
    const request = new Reader(unsealOpen({ policyUri, message: frame, offset: r.o, privateKey: own.privateKey, peerCertificate }), 8);
    request.nodeId(); request.nodeId(); request.dateTime(); request.u32(); request.u32(); request.str(); request.u32(); request.extensionObject();
    request.u32(); request.u32();
    const encrypted = request.u32() === 3;
    const clientNonce = request.bytes();
    socket.secure = {
      policy: POLICIES[policyName(policyUri)], peerCertificate, encrypted,
      send: deriveKeys(policyUri, NONCE, clientNonce), receive: deriveKeys(policyUri, clientNonce, NONCE),
    };
    return sealOpen({ policyUri, channel: 0x53550001, plain: openResponse(NONCE), certificate: own.certificate, privateKey: own.privateKey, peerCertificate });
  }

  function service(frame, socket) {
    const secure = socket.secure;
    const r = new Reader(secure ? unseal({ message: frame, offset: 16, keys: secure.receive, encrypted: secure.encrypted }) : frame.subarray(16));
    const seq = r.u32();
    r.u32();
    const type = r.nodeId();
    r.nodeId(); r.dateTime(); r.u32(); r.u32(); r.str(); r.u32(); r.extensionObject();
    const reply = (id, body, status = 0) => message(seq, Buffer.concat([typeId(id), responseHeader(status), body]), secure);
    const fault = (status) => reply(397, Buffer.alloc(0), status);
    const endpoints = () => endpointList(socket, serverName, { username, securedOnly, certificate: own.certificate, protectPassword: !!swapCertificate });
    if (type === 'i=428') return reply(431, array(endpoints()));
    if (type === 'i=461') {
      stats.sessions += 1;
      socket.once('close', () => { if (socket.session) stats.sessions -= 1; });
      socket.session = true;
      r.str(); r.str(); r.localizedText(); r.u32(); r.str(); r.str(); r.i32(); r.str(); r.str(); r.str();
      const clientNonce = r.bytes();
      const proof = secure ? [uaString(secure.policy.signatureUri), bytes(sign(secure.policy, Buffer.concat([r.bytes(), clientNonce]), own.privateKey))] : [uaString(null), byteStringNull()];
      return reply(464, Buffer.concat([
        encodeNodeId('ns=1;i=1'), encodeNodeId('ns=1;i=77'), f64(60000), bytes(NONCE), bytes(swapCertificate || own.certificate),
        array(endpoints()), i32le(-1), ...proof, u32(0),
      ]));
    }
    if (type === 'i=467') {
      stats.signIns += 1;
      r.str();
      const signature = r.bytes();
      if (secure && !verify(secure.policy, Buffer.concat([own.certificate, NONCE]), publicKeyOf(secure.peerCertificate), signature)) return fault(0x80580000);
      r.i32(); r.i32();
      const kind = r.nodeId();
      r.u8();
      const token = new Reader(r.bytes());
      token.str();
      if (kind === 'i=324') {
        const user = token.str();
        const secret = decrypt(secure.policy, token.bytes(), own.privateKey);
        const given = secret.subarray(4, 4 + secret.readUInt32LE(0) - NONCE.length).toString();
        if (user !== username || given !== password) return fault(0x801f0000);
      }
      return reply(470, Buffer.concat([bytes(NONCE), i32le(-1), i32le(-1)]));
    }
    if (type === 'i=473') { if (socket.session) stats.sessions -= 1; socket.session = false; return reply(476, Buffer.alloc(0)); }
    const refs = (id, from) => {
      const node = NODES[id];
      if (!node) return Buffer.concat([u32(0x80340000), byteStringNull(), i32le(-1)]);
      const page = (node.children || []).slice(from, from + 2);
      const more = from + 2 < (node.children || []).length;
      return Buffer.concat([u32(0), more ? bytes(Buffer.from(JSON.stringify([id, from + 2]))) : byteStringNull(), array(page.map(reference))]);
    };
    if (type === 'i=527') {
      r.nodeId(); r.dateTime(); r.u32(); r.u32();
      const ids = r.array((x) => { const id = x.nodeId(); x.u32(); x.nodeId(); x.u8(); x.u32(); x.u32(); return id; });
      return reply(530, Buffer.concat([array(ids.map((id) => refs(id, 0))), i32le(-1)]));
    }
    if (type === 'i=533') {
      r.u8();
      const points = r.array((x) => JSON.parse(x.bytes().toString()));
      return reply(536, Buffer.concat([array(points.map(([id, from]) => refs(id, from))), i32le(-1)]));
    }
    if (type === 'i=631') {
      r.f64(); r.u32();
      const wanted = r.array((x) => { const id = x.nodeId(); const attribute = x.u32(); x.str(); x.u16(); x.str(); return { id, attribute }; });
      return reply(634, Buffer.concat([array(wanted.map(dataValue)), i32le(-1)]));
    }
    return fault(0x800b0000);
  }

  function buildAck() {
    const body = Buffer.alloc(20);
    body.writeUInt32LE(0, 0); // ProtocolVersion
    body.writeUInt32LE(65536, 4); // ReceiveBufferSize
    body.writeUInt32LE(65536, 8); // SendBufferSize
    body.writeUInt32LE(4 * 1024 * 1024, 12); // MaxMessageSize
    body.writeUInt32LE(64, 16); // MaxChunkCount
    const size = 8 + body.length;
    return Buffer.concat([Buffer.from('ACKF', 'latin1'), u32(size), body]);
  }

  function buildError(code, reason) {
    const reasonBuf = Buffer.from(reason || '', 'utf8');
    const body = Buffer.alloc(8 + reasonBuf.length);
    body.writeUInt32LE(code >>> 0, 0); // Error (StatusCode)
    body.writeInt32LE(reasonBuf.length, 4); // Reason string length
    reasonBuf.copy(body, 8);
    const size = 8 + body.length;
    return Buffer.concat([Buffer.from('ERRF', 'latin1'), u32(size), body]);
  }

  return await new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ server, stats, port: server.address().port }));
  });
}

const NONCE = crypto.randomBytes(32);

const variable = (name, type, value, extra = {}) => ({ name, variable: true, type, value, ...extra });
export const NODES = {
  'i=85': { name: 'Objects', children: ['i=2253', 'ns=2;s=Boiler'] },
  'i=2253': { name: 'Server', children: ['i=2258'] },
  'i=2258': variable('CurrentTime', 13, Buffer.alloc(8)),
  // Boiler refers back to Objects, as real address spaces contain loops.
  'ns=2;s=Boiler': { name: 'Boiler', children: ['ns=2;s=Boiler.Temperature', 'ns=2;s=Boiler.Running', 'ns=2;s=Boiler.Recipe', 'ns=2;s=Boiler.Burner', 'i=85'] },
  'ns=2;s=Boiler.Temperature': variable('Temperature', 11, f64(81.25)),
  'ns=2;s=Boiler.Running': variable('Running', 1, Buffer.from([1])),
  'ns=2;s=Boiler.Recipe': variable('Recipe', 12, uaString('Steam, 6 bar')),
  'ns=2;s=Boiler.Burner': { name: 'Burner', children: ['ns=2;i=7', 'ns=2;i=8'] },
  'ns=2;i=7': variable('Setpoints', 11, array([f64(70), f64(80), f64(90)]), { array: true }),
  'ns=2;i=8': variable('FlameSensor', 11, null, { status: 0x808c0000 }),
};

function reference(id) {
  const n = NODES[id];
  return Buffer.concat([
    typeId(35), u8(1), encodeNodeId(id), u16le(0), uaString(n.name), localizedText(n.name),
    u32(n.variable ? 2 : 1), nodeIdNull(),
  ]);
}

function dataValue({ id, attribute }) {
  const n = NODES[id];
  const bad = (status) => Buffer.concat([u8(2), u32(status)]);
  if (!n) return bad(0x80340000);
  if (attribute === 2) return Buffer.concat([u8(1), u8(6), i32le(n.variable ? 2 : 1)]);
  if (!n.variable) return bad(0x80350000);
  if (n.status) return bad(n.status);
  return Buffer.concat([u8(1), u8(n.type | (n.array ? 0x80 : 0)), n.value]);
}

// Splits a response into chunks of at most 200 bytes.
function message(seq, body, secure) {
  const out = [];
  for (let o = 0; o < body.length; o += 200) {
    const part = body.subarray(o, o + 200);
    const last = o + 200 >= body.length;
    const type = last ? 'MSGF' : 'MSGC';
    const head = Buffer.concat([u32(0x53550001), u32(0x746f6b31)]);
    const plain = Buffer.concat([u32(seq + out.length), u32(seq), part]);
    out.push(secure
      ? seal({ type, head, plain, keys: secure.send, encrypted: secure.encrypted })
      : Buffer.concat([Buffer.from(type, 'latin1'), u32(16 + plain.length), head, plain]));
  }
  return Buffer.concat(out);
}

// Sequence header and OpenSecureChannelResponse.
function openResponse(nonce) {
  return Buffer.concat([
    u32(1), u32(1), nodeId4(449), responseHeader(), u32(0),
    // SecurityToken: ChannelId, TokenId, CreatedAt, RevisedLifetime
    u32(0x53550001), u32(0x746f6b31), dateTime0(), u32(3600000),
    bytes(nonce),
  ]);
}

function buildOpn() {
  const body = Buffer.concat([u32(0x53550001), uaString(SEC_POLICY_NONE), byteStringNull(), byteStringNull(), openResponse(null)]);
  return Buffer.concat([Buffer.from('OPNF', 'latin1'), u32(8 + body.length), body]);
}

function endpointList(socket, serverName, { username, securedOnly, certificate, protectPassword }) {
  const url = `opc.tcp://127.0.0.1:${socket.localPort}`;
  const secured = [
    endpointDescription(url, serverName, 2 /* Sign */, SEC_POLICY_B256, 2, username, certificate),
    endpointDescription(url, serverName, 3 /* SignAndEncrypt */, SEC_POLICY_B256, 3, username, certificate),
  ];
  return securedOnly ? secured : [endpointDescription(url, serverName, 1 /* None */, SEC_POLICY_NONE, 0, username, certificate, protectPassword ? SEC_POLICY_B256 : null), ...secured];
}

function endpointDescription(url, serverName, mode, policyUri, level, username, certificate = null, tokenPolicy = null) {
  return Buffer.concat([
    uaString(url), // EndpointUrl
    uaString(`urn:fieldscope:${serverName}`), // ApplicationUri
    uaString('urn:fieldscope:product'), // ProductUri
    localizedText(serverName), // ApplicationName
    u32(0), // ApplicationType: Server
    uaString(null), // GatewayServerUri
    uaString(null), // DiscoveryProfileUri
    i32le(1), uaString(url), // DiscoveryUrls
    bytes(certificate), // ServerCertificate
    u32(mode), // SecurityMode
    uaString(policyUri), // SecurityPolicyUri
    i32le(1), userTokenPolicy(username, tokenPolicy), // UserIdentityTokens
    uaString(TRANSPORT_URI), // TransportProfileUri
    u8(level), // SecurityLevel
  ]);
}

// UserTokenPolicy: PolicyId, TokenType, IssuedTokenType, IssuerEndpointUrl, SecurityPolicyUri
function userTokenPolicy(username, policyUri) {
  return Buffer.concat([
    uaString(username ? 'user' : 'anonymous'),
    u32(username ? 1 : 0), // TokenType
    uaString(null),
    uaString(null),
    uaString(policyUri),
  ]);
}

// ResponseHeader: timestamp, requestHandle, serviceResult, diagnostics,
// stringTable(-1), additionalHeader(null ExtensionObject).
function responseHeader(status = 0) {
  return Buffer.concat([dateTime0(), u32(0), u32(status), u8(0), i32le(-1), nodeIdNull(), u8(0)]);
}

function localizedText(text) {
  return Buffer.concat([u8(0x02), uaString(text)]); // encoding: text present
}

function u8(n) { return Buffer.from([n & 0xff]); }
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; }
function i32le(n) { const b = Buffer.alloc(4); b.writeInt32LE(n, 0); return b; }
const byteStringNull = () => i32le(-1);
const nodeId4 = (id) => Buffer.concat([u8(0x01), u8(0x00), u16le(id)]);
const nodeIdNull = () => Buffer.from([0x00, 0x00]);
const dateTime0 = () => Buffer.alloc(8);
function u16le(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n, 0); return b; }
function uaString(s) {
  if (s == null) { const b = Buffer.alloc(4); b.writeInt32LE(-1, 0); return b; }
  const body = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(4); len.writeInt32LE(body.length, 0);
  return Buffer.concat([len, body]);
}
