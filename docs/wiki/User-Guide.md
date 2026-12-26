# User guide

## The window

- **Left panel:** Home, Evidence, and the protocols grouped by type. Press `Ctrl+K` (`⌘K` on a Mac) to jump to a protocol.
- **Top bar:** the open session and whether it is read-only or armed for writes.
- **Workspace:** the target address, and a tab for each thing the selected protocol can do.
- **Evidence strip:** along the bottom, the results saved in this session.

## Sessions

Pressing **Connect** opens a session, which is a record of your work against one address. It does not contact the device; the first check you run does that. Opening another session closes the current one.

If you leave the port empty, Fieldscope uses the protocol's standard port.

## Tabs

Only the tabs a protocol supports are shown.

| Tab | What it does |
|---|---|
| Connect | Checks that the endpoint accepts a connection |
| Identify | Reads who the device says it is and its status |
| Browse | Lists what the device exposes, such as points, topics or endpoints |
| Read | Reads specific values |
| Write | Changes a value. See [Writing to devices](Writing-to-Devices.md) |
| Monitor | Polls repeatedly and charts response time, jitter and loss |
| Diagnose | Runs the checks and gives a verdict |
| Raw | Shows the bytes or transcript behind the last result, where the driver records them |

If you only run one, run **Diagnose**. Check the target settings first: a wrong rack, slot, link address or community string looks the same as a faulty device.

Settings that belong to the device, such as rack and slot, link address or login, are in the target bar beside the host. They apply to every tab. If you change one, press **Reconnect** to use it.

## Verdicts

| Level | Meaning |
|---|---|
| OK | The check passed |
| Info | Worth knowing; probably not a fault |
| Warn | Something is degraded or misconfigured |
| Error | Something is broken or unreachable |

A verdict is a rule matched against what the device returned. It is a strong lead rather than proof, so use the Raw tab to check the evidence yourself. You can read and edit the rules; see [Rulepacks](Rulepacks.md).

![An SNMP verdict pointing to a damaged cable](../images/snmp.webp)

## Finding an intermittent fault

1. Open **Monitor** and press **Start monitor**.
2. Leave it running while you move the cable, start the drive, or wait for the fault.
3. Press **Stop monitor**.

Stopping saves a summary with a verdict such as stable, intermittent loss, high jitter or down. Closing the session without stopping the monitor first discards that summary.

![Monitor charting the response time of a Modbus device](../images/monitor.webp)

## Request limits

Each session can run a burst of 20 operations, then 10 per second. Monitors poll no faster than four times per second. One operation can still send many packets: an IP scan opens up to 64 connections at once and covers at most 1,024 hosts.
