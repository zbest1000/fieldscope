# Quick start

This takes about five minutes and needs no hardware. You will start a set of simulated devices and diagnose a fault on one of them.

## 1. Start Fieldscope and the simulators

With Docker:

```bash
git clone https://github.com/zbest1000/fieldscope.git
cd fieldscope
docker compose --profile lab up --build
```

Open `http://localhost:25100`. The simulated devices are at the host name `simlab`.

With Node.js 20 or later instead:

```bash
npm run install:all
npm start                          # terminal 1
node server/test/sim-lab.js        # terminal 2
```

Open `http://localhost:25100` and use `127.0.0.1` as the host.

## 2. Diagnose a fault

1. Choose **Modbus TCP** in the left panel.
2. Enter the host, set the port to `5021`, and press **Connect**.
3. Open the **Diagnose** tab and press **Run diagnosis**.

You should see **Gateway reachable, downstream slave not responding**. The network and the gateway are fine; the serial device behind the gateway is not. The verdict lists what to check next.

Change the port to `5020` and run it again to see a healthy device.

## 3. Look at the evidence

- The **Raw** tab shows the bytes sent and received.
- The **Evidence** page lists every session you have opened. Open one to see its history or export a report.

## 4. Try another fault

| Protocol | Port | What you should find |
|---|---|---|
| SNMP | 1161 | A network port that is up but accumulating errors |
| EtherNet/IP | 44819 | A drive with a major unrecoverable fault |
| BACnet/IP | 47809 | A controller that answers but is not operational |
| OPC UA (Browse tab) | 4840 | A server that still offers an unsecured endpoint |
| OPC UA (Read tab) | 4840 | A boiler with a failed flame sensor |

The [simulator lab](Simulator-Lab.md) lists the rest. When you are ready for a real device, read [Limitations](Limitations.md) first.
