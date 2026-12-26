// ICMP driver (§6.1, §12 phase 1). The trivial driver that proves the
// manifest/verb/artifact loop end-to-end.
//
// Raw ICMP needs root + raw sockets. To stay privilege-free and cross-platform,
// this driver shells out to the system `ping`, parses reachability + RTT, and
// still returns the uniform Artifact with a "raw" transcript so the Raw tab has
// something real to show.

import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import { makeArtifact } from '../contract/contract.js';

export const manifest = {
  id: 'icmp',
  display_name: 'ICMP (ping)',
  domain: 'it',
  group: 'discovery',
  transport: ['icmp'],
  default_port: null,
  requires_admin: false,
  mode: 'full',
  lib: '🟢',
  describe: 'Reachability, RTT baseline. The top "is it even on the network" check.',
  verbs: ['identify', 'monitor', 'diagnose'],
  params: {
    identify: { count: { type: 'number', default: 4, min: 1, max: 20 } },
    monitor: { cadence: { type: 'number', default: 1000, min: 250, max: 10000 } },
  },
};

// Overall deadline: one second per probe plus a few for the last reply. Linux
// spells it -w; on macOS and BSD it is -t, which on Linux would set the TTL.
export function pingArgs(platform, host, count) {
  const deadline = String(count + 4);
  if (platform === 'win32') return ['-n', String(count), '-w', '1000', host];
  if (platform === 'linux') return ['-c', String(count), '-w', deadline, host];
  return ['-c', String(count), '-t', deadline, host];
}

async function ping(host, count) {
  // A name that does not resolve is not a device that does not answer. This also
  // keeps a "host" such as "-f" from reaching ping as an option.
  if (!net.isIP(host)) {
    try {
      await dns.lookup(host);
    } catch {
      throw new Error(`no address found for "${host}"; check the name or use the IP address`);
    }
  }
  // LC_ALL: some ping versions translate their output.
  const options = { timeout: (count * 2 + 6) * 1000, env: { ...process.env, LC_ALL: 'C' } };
  return new Promise((resolve, reject) => {
    execFile('ping', pingArgs(os.platform(), host, count), options, (err, stdout, stderr) => {
      // A missing binary says nothing about the target. Fail loudly instead of
      // letting it read as "host unreachable".
      if (err && err.code === 'ENOENT') {
        reject(new Error('the system "ping" command is not installed, so ICMP checks cannot run'));
        return;
      }
      resolve({ stdout: stdout || '', stderr: stderr || '', failed: !!err });
    });
  });
}

// Windows translates ping's words, so read only what every language shares:
//   Antwort von 10.0.0.5: Bytes=32 Zeit=12ms TTL=64     (IPv4: ends in TTL=)
//   Reply from fe80::1: time<1ms                        (IPv6: one = or <)
// "Destination host unreachable" lines have neither, although Windows counts
// them as received. Its summary does not say "transmitted", so use the count.
export function parseWindows(stdout, count) {
  const times = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /[=<]\s*(\d+)\s*ms\s+TTL=/i.exec(line) || /^[^=<]*[=<]\s*(\d+)\s*ms\s*$/i.exec(line);
    if (m) times.push(Number(m[1]));
  }
  return summarize(times, count, Math.min(times.length, count));
}

export function parseUnix(stdout) {
  const times = [...stdout.matchAll(/time[=<]\s*([\d.]+)\s*ms/gi)].map((m) => Number(m[1]));
  const txMatch = stdout.match(/(\d+)\s+packets transmitted/i);
  const rxMatch = stdout.match(/(\d+)\s+(?:packets )?received/i);
  const transmitted = txMatch ? Number(txMatch[1]) : times.length;
  const received = rxMatch ? Number(rxMatch[1]) : times.length;
  return summarize(times, transmitted, received);
}

const parse = (stdout, count) => (os.platform() === 'win32' ? parseWindows(stdout, count) : parseUnix(stdout));

function summarize(times, transmitted, received) {
  const loss = transmitted ? (transmitted - received) / transmitted : 1;
  const stats =
    times.length > 0
      ? {
          min: Math.min(...times),
          avg: times.reduce((a, b) => a + b, 0) / times.length,
          max: Math.max(...times),
          jitter: times.length > 1 ? stddev(times) : 0,
        }
      : null;
  return { transmitted, received, loss, times, stats };
}

function stddev(xs) {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

// Facts for the icmp rulepack.
function facts(p) {
  return {
    reachable: p.received > 0,
    loss_pct: Math.round(p.loss * 100),
    received: p.received,
    transmitted: p.transmitted,
    rtt_avg: p.stats ? p.stats.avg : null,
    jitter: p.stats ? p.stats.jitter : null,
  };
}

export const verbs = {
  async identify(ctx) {
    const count = ctx.params?.count ?? 4;
    const { stdout, stderr } = await ping(ctx.host, count);
    const p = parse(stdout, count);
    return {
      artifact: makeArtifact({
        verb: 'identify',
        raw: stdout + (stderr ? `\n${stderr}` : ''),
        result: {
          host: ctx.host,
          reachable: p.received > 0,
          transmitted: p.transmitted,
          received: p.received,
          loss_pct: Math.round(p.loss * 100),
          rtt: p.stats,
        },
      }),
      facts: facts(p),
    };
  },

  async diagnose(ctx) {
    const count = ctx.params?.count ?? 4;
    const { stdout } = await ping(ctx.host, count);
    const p = parse(stdout, count);
    return { facts: facts(p), rulepack: 'icmp', raw: stdout };
  },

  // Monitor emits one sample per tick; the orchestrator handles cadence and
  // rolls the sparkline/stats.
  async monitorSample(ctx) {
    const { stdout } = await ping(ctx.host, 1);
    const p = parse(stdout, 1);
    const rtt = p.times[0] ?? null;
    return { value: rtt, ok: p.received > 0, raw: stdout };
  },
};
