// OPC UA driver (§6.4, §12 phase 5).
//
// Connect, identify and diagnose use the UACP Hello/Acknowledge handshake,
// which answers "is this an OPC UA server and does it accept this URL". Browse
// lists the endpoints and their security. Read signs in and lists variables
// with their values. The binary protocol itself is in opcua-client.js.

import { tcpConnect, tcpRequest } from '../transport/transport.js';
import { makeArtifact } from '../contract/contract.js';
import { UaClient, UaError, Reader, buildHello, encodeNodeId, messageComplete, statusText } from './opcua-client.js';
import { clientIdentity, leafCertificate, thumbprint } from './opcua-security.js';
import { KnownServers } from './opcua-known-servers.js';
import { dataDir } from '../data-dir.js';

// Automatic avoids encryption when it can, because an encrypted connection only
// works after someone has trusted Fieldscope's certificate on the server.
const SECURITY = { type: 'enum', options: ['automatic', 'none', 'encrypted'], default: 'automatic' };

export const manifest = {
  id: 'opcua',
  display_name: 'OPC UA',
  domain: 'iiot',
  group: 'iiot',
  transport: ['tcp'],
  default_port: 4840,
  mode: 'full',
  lib: '🟢 built-in read-only client',
  describe:
    'Checks the endpoint and sign-in, lists the security each endpoint offers, and reads variables, with or without encryption.',
  verbs: ['connect', 'identify', 'browse', 'read', 'monitor', 'diagnose'],
  connection: ['endpoint_url', 'security', 'username', 'password'],
  params: {
    connect: { endpoint_url: { type: 'string' } },
    identify: { endpoint_url: { type: 'string' } },
    browse: { endpoint_url: { type: 'string' }, timeout: { type: 'number', min: 500, max: 30000 } },
    read: {
      endpoint_url: { type: 'string' },
      security: SECURITY,
      username: { type: 'string' },
      password: { type: 'string', secret: true },
      node: { type: 'string', label: 'node ID (blank = everything)' },
      max_points: { type: 'number', default: 200, min: 1, max: 2000 },
    },
    monitor: { endpoint_url: { type: 'string' } },
    diagnose: { endpoint_url: { type: 'string' }, security: SECURITY, username: { type: 'string' }, password: { type: 'string', secret: true } },
  },
};

// A subset of OPC UA StatusCodes relevant to the UACP handshake (Part 6 / Part 4).
// Short display name for a SecurityPolicy URI (…/SecurityPolicy#Basic256Sha256).
function policyShort(uri) {
  if (!uri) return null;
  const hash = uri.lastIndexOf('#');
  return hash >= 0 ? uri.slice(hash + 1) : uri;
}

function parseResponse(buf) {
  if (buf.length < 8) return { error: 'short-frame' };
  const type = buf.toString('latin1', 0, 3);
  const size = buf.readUInt32LE(4);
  if (type === 'ACK') {
    return {
      type,
      ack: {
        protocol_version: buf.readUInt32LE(8),
        receive_buffer: buf.readUInt32LE(12),
        send_buffer: buf.readUInt32LE(16),
        max_message_size: buf.readUInt32LE(20),
        max_chunk_count: buf.readUInt32LE(24),
      },
    };
  }
  if (type === 'ERR') {
    const code = buf.readUInt32LE(8);
    const reason = new Reader(buf, 12).str();
    return { type, error_code: code, error_text: statusText(code), reason };
  }
  return { type, size, note: 'unexpected UACP message type' };
}

function client(ctx) {
  return new UaClient({
    host: ctx.host,
    port: ctx.port || 4840,
    endpointUrl: ctx.params?.endpoint_url,
    timeout: ctx.params?.timeout ?? 5000,
    security: ctx.params?.security,
    identity: () => clientIdentity(dataDir()),
    known: new KnownServers(dataDir()),
  });
}

const login = (ctx) => ({ username: ctx.params?.username, password: ctx.params?.password });

// Why a session could not be used, for the rulepack.
function sessionFacts(err) {
  return { ok: !err, problem: err ? err.kind || 'network' : null, error: err ? err.message : null };
}

// Lists the variables below `start` (or `start` itself) with their values.
const OBJECTS = 'i=85';
const SERVER = 'i=2253'; // diagnostics of the server itself; hundreds of nodes
const READ_TIME_LIMIT = 20000;

async function readBelow(ua, start, maxPoints) {
  const deadline = Date.now() + READ_TIME_LIMIT;
  const variables = [];
  const skipped = [];
  let complete = true;
  const [kind] = await ua.read([start], 2);
  if (kind.status >>> 30 === 2) throw new UaError(`${start}: ${statusText(kind.status)}`, { status: kind.status });
  if (kind.value === 2) variables.push({ node: start, name: null, path: 'Value' });

  const seen = new Set([start]);
  let level = [{ node: start, path: '' }];
  while (level.length && complete) {
    const next = [];
    for (let i = 0; i < level.length && complete; i += 10) {
      const batch = level.slice(i, i + 10);
      const results = await ua.browse(batch.map((n) => n.node), maxPoints + 1);
      results.forEach((res, k) => {
        const parent = batch[k];
        if (res.status >>> 30 === 2) skipped.push({ area: parent.path || start, error: statusText(res.status) });
        if (res.more) complete = false;
        for (const ref of res.refs) {
          // Nodes on another server cannot be read from this one.
          if (seen.has(ref.node) || /^(svr|nsu)=/.test(ref.node)) continue;
          if (ref.node === SERVER && start === OBJECTS) continue;
          seen.add(ref.node);
          const path = parent.path ? `${parent.path} / ${ref.name}` : ref.name;
          if (ref.variable) variables.push({ node: ref.node, name: ref.name, path: parent.path || (start === OBJECTS ? 'Objects' : start) });
          next.push({ node: ref.node, path });
        }
      });
      if (variables.length > maxPoints || seen.size > 5000 || Date.now() > deadline) complete = false;
    }
    level = next;
  }

  const chosen = variables.slice(0, maxPoints);
  const areas = new Map();
  let bad = 0;
  for (let i = 0; i < chosen.length; i += 50) {
    const batch = chosen.slice(i, i + 50);
    const values = await ua.read(batch.map((v) => v.node));
    batch.forEach((v, k) => {
      const d = values[k] || { status: 0x80010000 };
      const failed = d.status >>> 30 === 2;
      if (failed) bad += 1;
      if (!areas.has(v.path)) areas.set(v.path, []);
      areas.get(v.path).push({
        ref: v.node,
        name: v.name,
        value: failed ? statusText(d.status) : showValue(d.value),
        type: d.type || '',
        time: d.time || null,
      });
    });
  }
  return { tree: [...[...areas].map(([area, points]) => ({ area, points })), ...skipped], count: chosen.length, bad, complete };
}

function showValue(value) {
  if (!Array.isArray(value)) return value === null ? '(empty)' : value;
  const shown = value.slice(0, 20).map((v) => String(v)).join(', ');
  return `[${shown}${value.length > 20 ? `, … ${value.length - 20} more` : ''}]`;
}

async function handshake(ctx) {
  const timeout = ctx.params?.timeout ?? 3000;
  const port = ctx.port || 4840;
  const endpointUrl = ctx.params?.endpoint_url || `opc.tcp://${ctx.host}:${port}`;
  const { socket, connectMs } = await tcpConnect(ctx.host, port, timeout);
  try {
    const hello = buildHello(endpointUrl);
    const { data, rttMs } = await tcpRequest(socket, hello, { timeout, isComplete: messageComplete });
    return { request: hello, response: data, parsed: parseResponse(data), endpointUrl, connectMs, rttMs };
  } finally {
    socket.destroy();
  }
}

function bytesRaw(req, res) {
  return {
    tx: req ? Buffer.from(req).toString('hex') : null,
    rx: res ? Buffer.from(res).toString('hex') : null,
  };
}

function facts(parsed, rttMs) {
  return {
    transport: { tcp_connect: 'success' },
    uacp: {
      ack: parsed.type === 'ACK',
      error: parsed.type === 'ERR' ? parsed.error_text : null,
      type: parsed.type,
    },
    timeout: false,
    rtt_ms: rttMs,
  };
}

function errorFacts(err) {
  const timeout = err.code === 'ETIMEDOUT';
  return {
    transport: { tcp_connect: timeout ? 'success' : 'fail', error: err.code || err.message },
    uacp: { ack: false, type: null },
    timeout,
  };
}

// Facts for a failure in the client. A protocol error proves TCP worked.
function clientErrorFacts(err) {
  if (!(err instanceof UaError)) return errorFacts(err);
  const hello = err.stage === 'hello';
  return {
    transport: { tcp_connect: 'success' },
    uacp: { ack: !hello && err.kind !== 'not-opcua', type: hello ? 'ERR' : null, error: hello ? statusText(err.status) : null },
    session: sessionFacts(err),
    timeout: false,
  };
}

export const verbs = {
  async connect(ctx) {
    try {
      const r = await handshake(ctx);
      const ok = r.parsed.type === 'ACK';
      return {
        artifact: makeArtifact({
          verb: 'connect',
          raw: bytesRaw(r.request, r.response),
          decode: r.parsed,
          result: {
            handshake: ok ? 'acknowledged' : r.parsed.type,
            endpoint_url: r.endpointUrl,
            negotiated: ok ? r.parsed.ack : null,
            error: r.parsed.type === 'ERR' ? `${r.parsed.error_text}${r.parsed.reason ? ` — ${r.parsed.reason}` : ''}` : null,
            rtt_ms: r.rttMs,
          },
        }),
        facts: facts(r.parsed, r.rttMs),
      };
    } catch (err) {
      return {
        artifact: makeArtifact({
          verb: 'connect',
          raw: `error: ${err.code || err.message}`,
          result: { handshake: 'failed', error: err.code || err.message },
          error: err,
        }),
        facts: errorFacts(err),
      };
    }
  },

  // Identify surfaces the negotiated transport limits — the server's declared
  // receive/send buffers and message/chunk caps.
  async identify(ctx) {
    try {
      const r = await handshake(ctx);
      if (r.parsed.type !== 'ACK') {
        return {
          artifact: makeArtifact({
            verb: 'identify',
            raw: bytesRaw(r.request, r.response),
            decode: r.parsed,
            result: { acknowledged: false, response: r.parsed.type, error: r.parsed.error_text || null, reason: r.parsed.reason || null },
          }),
          facts: facts(r.parsed, r.rttMs),
        };
      }
      return {
        artifact: makeArtifact({
          verb: 'identify',
          raw: bytesRaw(r.request, r.response),
          decode: r.parsed.ack,
          result: {
            acknowledged: true,
            endpoint_url: r.endpointUrl,
            receive_buffer: r.parsed.ack.receive_buffer,
            send_buffer: r.parsed.ack.send_buffer,
            max_message_size: r.parsed.ack.max_message_size || 'unlimited',
            max_chunk_count: r.parsed.ack.max_chunk_count || 'unlimited',
            rtt_ms: r.rttMs,
          },
        }),
        facts: facts(r.parsed, r.rttMs),
      };
    } catch (err) {
      return {
        artifact: makeArtifact({
          verb: 'identify',
          raw: `error: ${err.code || err.message}`,
          result: { acknowledged: false, error: err.code || err.message },
          error: err,
        }),
        facts: errorFacts(err),
      };
    }
  },

  // Browse lists the endpoints and the security each one offers: which one a
  // client should use, and whether it needs a certificate.
  async browse(ctx) {
    const ua = client(ctx);
    try {
      await ua.open();
      const endpoints = await ua.getEndpoints();
      // Endpoints usually share one URL, so the policy and mode are in the ref.
      const point = (ep) => ({
        ref: `${ep.endpoint_url} [${policyShort(ep.security_policy)}, ${ep.security_mode}]`,
        value: `${ep.security_mode} · level ${ep.security_level} · sign-in: ${[...new Set(ep.user_tokens.map((t) => t.kind))].join(', ') || 'none listed'}`,
        type: policyShort(ep.security_policy),
      });
      const open = endpoints.filter((e) => e.security_mode === 'None');
      const securedEps = endpoints.filter((e) => e.security_mode !== 'None');
      const tree = [];
      if (open.length) tree.push({ area: 'No security (None)', points: open.map(point) });
      if (securedEps.length) tree.push({ area: 'Secured (Sign / SignAndEncrypt)', points: securedEps.map(point) });
      const counts = { secured: securedEps.length, unsecured: open.length };
      return {
        artifact: makeArtifact({
          verb: 'browse',
          raw: ua.last,
          decode: endpoints.map(({ certificate, ...ep }) => ({ ...ep, server_certificate: certificate ? thumbprint(leafCertificate(certificate)) : null })),
          result: {
            endpoint_url: ua.endpointUrl,
            server_name: endpoints.find((e) => e.server_name)?.server_name || null,
            endpoints: endpoints.length,
            ...counts,
            rtt_ms: ua.rttMs,
            tree,
          },
        }),
        facts: {
          transport: { tcp_connect: 'success' },
          uacp: { ack: true },
          getendpoints: { ok: true, count: endpoints.length, ...counts },
          timeout: false,
          rtt_ms: ua.rttMs,
        },
      };
    } catch (err) {
      return {
        artifact: makeArtifact({
          verb: 'browse',
          raw: ua.last || `error: ${err.code || err.message}`,
          result: { endpoint_url: ua.endpointUrl, endpoints: 0, error: err.code || err.message },
          error: err,
        }),
        facts: { ...clientErrorFacts(err), getendpoints: { ok: false } },
      };
    } finally {
      await ua.close();
    }
  },

  // Read signs in and returns the variables below a node, or the node's own
  // value. Without a node it starts at Objects, so no node ID has to be known.
  async read(ctx) {
    const ua = client(ctx);
    const node = ctx.params?.node?.trim() || OBJECTS;
    const max = ctx.params?.max_points ?? 200;
    try {
      encodeNodeId(node);
      await ua.signIn(login(ctx));
      const r = await readBelow(ua, node, max);
      const notes = [];
      const security = ua.describeSecurity();
      if (security.expired) notes.push('The server certificate has expired. Clients that check it will refuse to connect.');
      if (!r.complete) notes.push(`Only the first ${r.count} variables are shown. Enter a node ID to read one part of the server, or raise max points.`);
      if (!r.count) notes.push('There are no variables here that this sign-in can see.');
      if (r.bad) notes.push(`${r.bad} of ${r.count} could not be read. The reason is shown in place of the value.`);
      return {
        artifact: makeArtifact({
          verb: 'read',
          raw: ua.last,
          result: { node, connection: security.text, points: r.count, unreadable: r.bad, complete: r.complete, note: notes.join(' ') || null, tree: r.tree },
        }),
        facts: { transport: { tcp_connect: 'success' }, uacp: { ack: true }, session: sessionFacts(null), timeout: false },
      };
    } catch (err) {
      return {
        artifact: makeArtifact({
          verb: 'read',
          raw: ua.last || `error: ${err.code || err.message}`,
          result: { node, points: 0, ...(err.kind === 'trust' && { client_certificate: '/api/opcua/certificate' }), ...(err.change && { certificate_change: err.change }) },
          error: err,
        }),
        facts: err.kind === 'input' ? {} : clientErrorFacts(err),
      };
    } finally {
      await ua.close();
    }
  },

  async monitorSample(ctx) {
    try {
      const r = await handshake(ctx);
      return { value: r.rttMs, ok: r.parsed.type === 'ACK', raw: bytesRaw(r.request, r.response) };
    } catch (err) {
      return { value: null, ok: false, raw: `error: ${err.code || err.message}` };
    }
  },

  async diagnose(ctx) {
    try {
      const r = await handshake(ctx);
      const f = facts(r.parsed, r.rttMs);
      if (f.uacp.ack) f.session = await trySignIn(ctx);
      return { facts: f, rulepack: 'opcua', raw: bytesRaw(r.request, r.response), decode: r.parsed };
    } catch (err) {
      return { facts: errorFacts(err), rulepack: 'opcua', raw: `error: ${err.code || err.message}` };
    }
  },
};

async function trySignIn(ctx) {
  const ua = client(ctx);
  try {
    await ua.signIn(login(ctx));
    return sessionFacts(null);
  } catch (err) {
    return sessionFacts(err);
  } finally {
    await ua.close();
  }
}

export { buildHello, parseResponse };
