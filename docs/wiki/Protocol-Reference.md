# Protocol reference

Fieldscope includes 20 drivers.

| Protocol | Port | Identify | Browse | Read | Write | Monitor | Diagnose |
|---|---|:-:|:-:|:-:|:-:|:-:|:-:|
| ICMP (ping) | n/a | ✓ |  |  |  | ✓ | ✓ |
| IP Scanner | n/a | ✓ | ✓ | ✓ |  | ✓ | ✓ |
| TCP/UDP Probe | 502 |  |  |  |  |  | ✓ |
| DHCP / BOOTP | 67 | ✓ |  |  | ✓ |  | ✓ |
| DNS | 53 | ✓ |  | ✓ |  |  | ✓ |
| NTP / SNTP | 123 | ✓ |  |  |  | ✓ | ✓ |
| TLS / Cert Inspector | 443 | ✓ |  |  |  |  | ✓ |
| HTTP / REST | 80 | ✓ |  | ✓ |  | ✓ | ✓ |
| SNMP v1/v2c | 161 | ✓ |  | ✓ |  | ✓ | ✓ |
| Modbus TCP | 502 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| EtherNet/IP + CIP | 44818 | ✓ |  | ✓ |  | ✓ | ✓ |
| S7comm | 102 | ✓ |  | ✓ |  | ✓ | ✓ |
| PROFINET DCP / LLDP | n/a | ✓ | ✓ |  | ✓ |  | ✓ |
| BACnet/IP | 47808 | ✓ | ✓ | ✓ |  | ✓ | ✓ |
| DNP3 | 20000 | ✓ | ✓ | ✓ |  | ✓ | ✓ |
| IEC 60870-5-104 | 2404 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| MQTT 3.1.1 | 1883 | ✓ | ✓ |  | ✓ | ✓ | ✓ |
| Sparkplug B | 1883 |  | ✓ | ✓ |  | ✓ | ✓ |
| OPC UA | 4840 | ✓ | ✓ | ✓ |  | ✓ | ✓ |
| CoAP | 5683 | ✓ | ✓ | ✓ |  |  | ✓ |

PROFINET DCP / LLDP works with the bundled simulator only. It cannot reach real devices yet.

## Network and IT

### ICMP (ping)
Reachability, round-trip time and packet loss, using your system's `ping` command. An unanswered ping can also mean that a firewall blocks it.

### IP Scanner
Finds hosts and open TCP ports. **Read** sweeps an address range on one port, **Browse** scans a port range on one host, and **Identify** checks a list of common IT and industrial ports. **Diagnose** warns when remote-access services are exposed, especially alongside control protocols.

Get permission before scanning a control network. Some older devices misbehave when they receive unexpected connections.

### TCP/UDP Probe
Shows whether a port is open, closed or filtered.

### DHCP / BOOTP
**Identify** broadcasts a discovery request and lists the servers that answer. **Diagnose** reports an error if more than one server replies, which often means a rogue server. **Write** requests an address for a MAC address. 

On a real network, set **client port** to `68` and run Fieldscope with administrator rights. DHCP servers reply to that port, so with the default setting (any free port) you will see "No DHCP OFFER received" even when a server is working.

### DNS
Forward and reverse lookups, and A, AAAA, MX, TXT, NS, CNAME, SOA and PTR records. You can query a specific server.

### NTP / SNTP
Reports the server's stratum, reference and synchronisation state, and how far this computer's clock is from it. **Diagnose** flags unsynchronised servers and offsets over one second.

### TLS / Cert Inspector
Shows the certificate and negotiated connection. **Diagnose** flags certificates that are expired, close to expiry, self-signed or untrusted.

### HTTP / REST
Status, headers, latency, and JSON responses as a list of values. Certificate errors are ignored here so that you can still reach a device with a self-signed certificate; use the TLS inspector to check the certificate.

### SNMP v1/v2c
Device details and interface counters. **Diagnose** picks out interfaces that are up but collecting errors, which usually means a cable, duplex or interference problem. SNMPv3 is not supported.

## Industrial

### Modbus TCP
Reads holding registers, input registers, coils and discrete inputs. **Diagnose** explains exception codes and distinguishes a failed gateway from a failed device behind it.

Values can span several registers. Choose a format (`uint16`, `int16`, `uint32`, `int32`, `float32`, `uint64`, `int64`, `float64` or, for reads, `string`) and a byte order:

| Order | Meaning | Bytes of `0x12345678` on the wire |
|---|---|---|
| `ABCD` | Big-endian (default) | `12 34 56 78` |
| `CDAB` | Words swapped | `56 78 12 34` |
| `BADC` | Bytes swapped in each word | `34 12 78 56` |
| `DCBA` | Little-endian | `78 56 34 12` |

If a value looks absurd, try the other byte orders against a reading you know. **Gain** and **offset** convert raw counts to engineering units: `raw × gain + offset`.

Addresses start at 0. A manual that lists register `40001` usually means holding register address `0`.

### EtherNet/IP + CIP
Reads the device's identity, state and fault status, and single CIP attributes by class, instance and attribute. It does not read Logix tags by name.

### S7comm
Connects to Siemens S7 controllers, reads the order number and firmware, and reads DB, M, I and Q memory. The rack and slot must be right: S7-300 is usually rack 0, slot 2; S7-1200 and S7-1500 are usually rack 0, slot 1.

On S7-1200 and S7-1500, reading data also requires PUT/GET access to be enabled and the data block to use standard (non-optimised) access.

### PROFINET DCP / LLDP
Discovery, port topology, station naming and IP settings. **Simulator only for now.** Real PROFINET discovery needs raw Ethernet access, which is not implemented.

## Utility and building

### BACnet/IP
Device discovery, system status, basic properties and the object list. There is no BBMD or foreign-device registration, so the device must be directly reachable.

### DNP3
Checks link addressing and reads class 0 data: binary inputs, analog inputs and counters. **Diagnose** explains the outstation's status flags, such as restart, need time, buffer overflow and corrupt configuration. Set the source and destination addresses to match the outstation. Secure Authentication is not supported.

### IEC 60870-5-104
Starts data transfer and runs a general interrogation. **Diagnose** recognises a link that never activates, a wrong common address and a rejected interrogation. **Write** sends a single command using select-before-operate.

## IIoT

### MQTT 3.1.1
Connects to a broker, lists topics seen during a short listening window, and publishes a message. **Browse** subscribes to every topic by default; use a narrower filter on a busy broker. TLS connections are not supported.

### Sparkplug B
Shows edge nodes, their birth and death state, and metric values. **Diagnose** detects sequence gaps and node deaths. A node that has not sent a birth message while you are listening shows aliases instead of names.

### OPC UA
**Browse** lists the endpoints with their security modes, policies and sign-in types, and warns about unsecured ones. **Read** lists variables with their current values. Leave the node ID blank to search the whole server, or enter one such as `ns=2;s=Boiler.Temperature` to read a variable or everything below an object. **Diagnose** also checks that you can sign in.

- **Security** is in the target bar. *Automatic* uses an unencrypted endpoint when there is one that keeps your password safe, and otherwise the strongest encrypted one. *None* and *encrypted* force the choice.
- Supported encryption is Basic256Sha256, Aes128_Sha256_RsaOaep and Aes256_Sha256_RsaPss. Older methods are left out because they are no longer safe.
- Sign-in is anonymous unless you enter a user name. If a server only accepts a readable password, Fieldscope does not send it. Certificate sign-in is not supported.
- Fieldscope remembers a server's certificate the first time it connects with encryption or a password. If a different one appears later at that address, it stops before signing in and asks you to accept it. It cannot tell whether the first one was genuine, so compare the thumbprint that **Read** shows. Unencrypted, anonymous reads have no such protection.
- A read stops at **max points** (200 by default) and says so. The server's own diagnostics are left out; enter `i=2253` to see them.
- Structures are shown by type only. Monitor charts response time, not values.

#### Letting Fieldscope connect with encryption

An OPC UA server only accepts encrypted connections from programs it trusts, so the first attempt normally fails. You do this once for each server:

1. Run **Read**. The error shows the name and thumbprint of Fieldscope's certificate.
2. On the server, find that certificate among the rejected ones and mark it as trusted. If the server has no such list, use **Download Fieldscope's certificate** and import the file.
3. Run **Read** again. Some servers need a restart first.

The certificate is created on first use and lasts ten years. It is stored with its private key in `opcua-client.pem`, in the same folder as your [evidence](Installation.md#settings). Keep that file private. If you delete it, every server has to trust the new one.

### CoAP
Discovers resources, reads them and explains error responses. DTLS is not supported.
