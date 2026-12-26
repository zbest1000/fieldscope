# Fieldscope documentation

Fieldscope is a diagnostics workbench for industrial and IT networks. You point it at a device, run a check, and get a plain-language verdict with suggested next steps. Everything you run is saved, so you can review it, compare it or export it later.

![Fieldscope diagnosing a Modbus gateway whose downstream device is offline](../images/diagnose.webp)

> **Status: 0.1.0, pre-release.** Every driver is tested against a protocol simulator. None has been validated on field hardware yet. Read [Limitations](Limitations.md) before you use it on a live network.

## Start here

| I want to | Read |
|---|---|
| Install it | [Installation](Installation.md) |
| Try it without any hardware | [Quick start](Quick-Start.md) |
| Learn the interface | [User guide](User-Guide.md) |
| See what each protocol supports | [Protocol reference](Protocol-Reference.md) |
| Change a value on a device | [Writing to devices](Writing-to-Devices.md) |
| Export a report or find what changed | [Evidence and baselines](Evidence-and-Baselines.md) |
| Know what it will not do | [Limitations](Limitations.md) |
| Run it safely on a plant network | [Security](Security.md) |
| Fix a problem | [Troubleshooting](Troubleshooting.md) |

## For developers

- [Development](Development.md): run from source, test, add a protocol
- [Rulepacks](Rulepacks.md): write your own diagnostic rules
- [Simulator lab](Simulator-Lab.md): 22 simulated devices, healthy and faulty
- [HTTP API](HTTP-API.md)
- [Design specification](https://github.com/zbest1000/fieldscope/blob/main/docs/ARCHITECTURE.md)
