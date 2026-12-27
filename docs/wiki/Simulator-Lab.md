# Simulator lab

The lab runs 22 simulated devices, so you can learn, demonstrate and test without hardware.

```bash
docker compose --profile lab up --build    # host name: simlab
node server/test/sim-lab.js                # host name: 127.0.0.1
```

| Protocol | Port | Behaviour |
|---|---|---|
| Modbus TCP | 5020 | Healthy; holding registers start at 1000 |
| Modbus TCP | 5021 | Gateway whose downstream device is offline |
| EtherNet/IP | 44818 | Healthy controller |
| EtherNet/IP | 44819 | Drive with a major unrecoverable fault |
| S7comm | 1102 | S7-300 at rack 0, slot 2; refuses any other slot |
| BACnet/IP | 47808/udp | Healthy controller |
| BACnet/IP | 47809/udp | Not operational |
| DNP3 | 20000 | Healthy; outstation 1024 |
| DNP3 | 20001 | Recently restarted; outstation 1025 |
| IEC 60870-5-104 | 2404 | Healthy; common address 1 |
| IEC 60870-5-104 | 2405 | Accepts connections but never activates |
| MQTT | 1883 | Open broker |
| MQTT | 1884 | Needs user `ops`, password `secret` |
| Sparkplug B | 1883 | Edge node `Plant1/Line3` |
| OPC UA | 4840 | One unsecured and two secured endpoints; a boiler with five variables, one of them faulty |
| OPC UA | 4841 | Encrypted connections only; user `ops`, password `secret` |
| SNMP | 1161/udp | Community `public`; errors on `eth1` |
| HTTP | 8080 | `/health` works; `/secure` returns 401; `/boom` returns 500 |
| CoAP | 5683/udp | Temperature, humidity and LED resources |
| DNS | 5354/udp | Zone `plant.local` |
| NTP | 1123/udp | Healthy; stratum 2 |
| DHCP | 6767/udp | Offers `10.10.0.50` |
| PROFINET DCP | 34964/udp | Two devices |

Two drivers take the simulator's address from their own fields in the target bar, not from the host:

- **DHCP:** set `server` to the simulator's IP address and `server port` to `6767`.
- **PROFINET DCP:** set `responder` to the simulator's IP address and `responder port` to `34964`.

For DNS, enter the simulator's IP address (not a host name) and port `5354` in the target bar, then use **Read** with a name such as `plc.plant.local`.
