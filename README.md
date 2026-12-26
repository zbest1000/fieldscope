# Fieldscope

[![CI](https://github.com/zbest1000/fieldscope/actions/workflows/ci.yml/badge.svg)](https://github.com/zbest1000/fieldscope/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Fieldscope is a diagnostics workbench for industrial and IT networks. Point it at a device, run a check, and it tells you what is wrong and what to look at next. It saves every result, so you can compare sessions or export a commissioning report.

It runs on your own machine and works without an internet connection.

![Fieldscope reporting that a Modbus gateway is reachable but the device behind it is not responding](docs/images/diagnose.webp)

> [!WARNING]
> **Pre-release (0.1.0).** Every driver is tested against a simulator, but none has been validated on field hardware. Fieldscope has no login. It accepts connections from your own machine only by default; if you change that, anyone who can reach it can use it, including to write to devices. See [limitations](docs/wiki/Limitations.md) and [security](docs/wiki/Security.md).

## What it does

- **Explains faults.** It separates a dead gateway from a dead device behind it, and a bad cable from a bad switch.
- **Covers 20 protocols** in one interface, from ping and DNS to Modbus, S7 and BACnet.
- **Shows its evidence.** You can inspect the raw bytes behind most results, and read or edit the rules that produced a verdict.
- **Finds what changed.** Save a device's settings as a baseline and compare against it later.
- **Starts read-only.** To write, you arm the session and confirm each change. Every write is logged.

## Try it

You need Docker. This starts Fieldscope and 22 simulated devices:

```bash
git clone https://github.com/zbest1000/fieldscope.git
cd fieldscope
docker compose --profile lab up --build
```

Open <http://localhost:25100>, choose **Modbus TCP**, connect to host `simlab` on port `5021`, and run **Diagnose**. The [quick start](docs/wiki/Quick-Start.md) continues from there, and also covers running without Docker.

## Install

Get the Windows installer or a portable bundle from [releases](https://github.com/zbest1000/fieldscope/releases). The [installation guide](docs/wiki/Installation.md) covers each option.

## Supported protocols

| Area | Protocols |
|---|---|
| Network and IT | ICMP, IP scanner, TCP/UDP probe, DHCP/BOOTP\*, DNS, NTP, TLS, HTTP, SNMP v1/v2c |
| Industrial | Modbus TCP\*, EtherNet/IP, S7comm, PROFINET DCP\* (simulator only) |
| Utility and building | BACnet/IP, DNP3, IEC 60870-5-104\* |
| IIoT | MQTT\*, Sparkplug B, OPC UA (endpoints and security only), CoAP |

\* Can also write. The [protocol reference](docs/wiki/Protocol-Reference.md) has the details and limits of each one.

## Documentation

- [User guide](docs/wiki/User-Guide.md)
- [Writing to devices](docs/wiki/Writing-to-Devices.md)
- [Evidence and baselines](docs/wiki/Evidence-and-Baselines.md)
- [Troubleshooting](docs/wiki/Troubleshooting.md)
- [All documentation](docs/wiki/Home.md)

## Contributing

Reports from real hardware are the most useful contribution right now, whether or not it worked. [Open an issue](https://github.com/zbest1000/fieldscope/issues) with the device's make, model and firmware.

To work on the code, see [development](docs/wiki/Development.md).

## License

[MIT](LICENSE). Copyright © 2026 Connected Core Industries.
