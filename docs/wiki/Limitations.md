# Limitations

Fieldscope is a pre-release. This page lists what to know before you rely on it.

## Tested on simulators only

Every driver is tested against a simulator written for this project. None has a recorded test on real hardware. Vendors interpret protocols differently, so expect to find problems. Start on a bench or a non-critical device, and compare important results with a tool you trust.

If you try it on real equipment, please [report what happened](https://github.com/zbest1000/fieldscope/issues), including when it works. Include the make, model and firmware.

## Not working yet

| Area | Limitation |
|---|---|
| PROFINET DCP / LLDP | Works with the simulator only. It has no raw Ethernet access, so it cannot see real devices. |
| OPC UA | Reads values only from servers that allow connections without encryption. No writes, subscriptions or certificates. |
| EtherNet/IP | Reads CIP attributes, not Logix tags by name. |
| SNMP | v1 and v2c only. |
| MQTT | No TLS and no MQTT 5. |
| DHCP | Needs client port 68 and administrator rights to hear real servers. |
| Packet capture | Not available. |
| Serial and fieldbus | No Modbus RTU, PROFIBUS, CAN or similar. |
| Wireless | No Bluetooth, Zigbee, LoRa or similar. |
| Safety protocols | Deliberately not supported. |

## In the application

- There are no user accounts or logins. By default only the computer it runs on can connect; anyone who can reach it has full use of it. See [Security](Security.md).
- The interface is English only.
- The network adapter cannot be selected. Your operating system chooses the route.
- The installer is not code-signed.

## Not a replacement for

Fieldscope is not a historian, a SCADA system, a permanent monitoring system or a device backup tool.
