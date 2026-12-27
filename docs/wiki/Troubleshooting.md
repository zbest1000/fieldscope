# Troubleshooting

## Starting

**The page does not load.** Check that the Fieldscope window is still open and shows no error. If another program uses port 25100, set `PORT` to a different number.

**It does not load from another computer.** Fieldscope accepts connections only from its own computer by default. Read [Security](Security.md) before you change `HOST`.

**"host … is not allowed".** You opened Fieldscope by a name it does not know. Use `localhost` or the IP address, or add the name to `FIELDSCOPE_ALLOWED_HOSTS`.

**`NODE_MODULE_VERSION` error.** Your Node.js version does not match the portable bundle, which needs 22.x. Install Node.js 22 or use the install bundle.

**Windows blocks the installer.** It is not code-signed yet. Check that you downloaded it from the project's releases page, then choose **More info** and **Run anyway**.

## Connecting to a device

**Everything times out.** Run **TCP/UDP Probe** against the device's port:

| Result | Likely cause |
|---|---|
| Open | The network is fine. Check protocol settings such as unit ID, rack and slot, or link address. |
| Closed | The device is there, but the service is off or uses another port. |
| Filtered | A firewall, a wrong address or a routing problem. |

**"Something answered, but not in this protocol".** Another service is using that port, or a converter is in the wrong mode. Check the port, then look at the reply in the **Raw** tab.

**"The device closed the connection without answering".** Its connections may all be in use, or it may only accept listed addresses. Close other programs that are connected to it.

**"ping command is not installed".** Install your system's ping package, such as `iputils-ping` on Debian and Ubuntu.

**"rate budget exceeded".** Wait a second and try again. See [request limits](User-Guide.md#request-limits).

**It worked until Fieldscope restarted.** Open sessions do not survive a restart. Press **Connect** again. Saved evidence is kept.

## Protocol-specific

| Symptom | Check |
|---|---|
| Modbus values are nonsense | Format and byte order; see [Modbus TCP](Protocol-Reference.md#modbus-tcp) |
| Modbus "illegal data address" | The address may be off by one; Fieldscope counts from 0 |
| S7 connection refused | Rack and slot. The default is slot 1; an S7-300 usually needs slot 2 |
| S7-1200 or S7-1500 identifies but will not read | PUT/GET access and optimised block access |
| SNMP does not answer | Community string, and whether the device allows this computer's address |
| BACnet does not answer | Whether the device is on another subnet |
| DNP3 connects but does not answer | Source and destination addresses |
| Sparkplug shows no nodes | Lengthen the listening window, or trigger a rebirth |
| No DHCP offers | Set client port to 68, run with administrator rights, and do not run in Docker |
| PROFINET finds nothing | Expected on real networks; see [Limitations](Limitations.md) |

## Getting help

[Open an issue](https://github.com/zbest1000/fieldscope/issues) with the Fieldscope version, your operating system, the protocol and device model, and what the Raw tab shows. Remove addresses and credentials first.
