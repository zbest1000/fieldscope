# Writing to devices

Fieldscope starts every session read-only. Five protocols can also write: Modbus TCP, IEC 60870-5-104, MQTT, DHCP/BOOTP and PROFINET DCP.

> **A write can move equipment.** Follow your site's lockout, permit and change-control procedures. Fieldscope's checks prevent accidental clicks. They are not a safety system.

## Make a write

1. Open a session and go to the **Write** tab.
2. Press **ARM** in the top bar and type `ARM`. The top bar turns amber and shows a countdown.
3. Enter the point and value, then press **Dry-run / preview**. Nothing is sent to change the device yet.
4. Check the target, the point, and the current and proposed values.
5. Press **Commit write**.
6. Press **DISARM** when you are done.

![Confirming a Modbus write from 1000 to 1500](../images/write.webp)

If the current value shows as a dash, Fieldscope could not read it. Find out why before you continue.

## What protects you

- **Arming expires** five minutes after you arm or after your last write.
- **Every write is confirmed on its own.** A confirmation works once.
- **Writes are recorded** in the audit log, with the value before and after. This cannot be turned off.
- **Modbus writes are read back** so you can see whether the device accepted the value.

## What each protocol writes

| Protocol | Operation |
|---|---|
| Modbus TCP | One coil, one register, or one 32-bit or 64-bit value across several registers |
| IEC 60870-5-104 | A single command (on or off), using select-before-operate |
| MQTT | Publishes one message to a topic |
| DHCP/BOOTP | Requests an address on behalf of a MAC address |
| PROFINET DCP | Station name or IP settings. Simulator only; see [Limitations](Limitations.md) |

## Not included

Fieldscope does not restrict which points can be written, check a value against the device's engineering range, or reverse a write automatically.
