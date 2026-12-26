# Evidence and baselines

Every check is saved as an *artifact*: the time, the result, any verdicts, and the raw bytes where the driver records them. The **Evidence** page is where you review them.

![A saved session with its verdicts and results](../images/evidence.webp)

## Review and export a session

Select a session to see everything that was run, in order. From there you can:

- **Export commissioning report:** a single HTML file with findings first, then the point list, history and write audit. Print it to PDF from your browser.
- **Inventory CSV:** every point found by Browse or Read.

The report hides fields that look like credentials, such as passwords and SNMP community strings. It cannot recognise a secret inside free text or a device value, so check a report before you send it. The evidence folder itself is not redacted or encrypted.

## Compare two sessions

Tick two sessions and press **Diff selected sessions**. Results are matched by position, so run the same checks in the same order in both sessions.

## Configuration baselines

A baseline is a snapshot of what a device reports: its identity and the points Browse finds. Use it to answer "what changed?"

1. With the session still open, go to **Evidence**, select the session and press **Save config baseline**.
2. Later, open **Config baselines** and press **Recheck**.

Fieldscope reads the device again and lists what was added, removed or changed. You can also tick two baselines and press **Compare drift**, export a baseline as JSON, or import one from another machine.

**Watch** repeats the check every five minutes while Fieldscope is running. You see a message when something changed or the check failed, and the latest result appears in the list. Watches stop when it restarts.

Keep in mind:

- A baseline is **not a device backup**. It cannot be restored to the device and does not include the program.
- Live process values count as changes. Baselines are most useful for identity, settings and endpoint lists.
- If the device cannot be read, Fieldscope says so instead of reporting a change. When only part of it can be read, those points are marked **unread**.
- A baseline remembers settings such as unit ID, rack and slot, or link address. It does **not** store passwords or community strings. To recheck a device that needs one, connect to it first with the same settings.

## Audit log

The audit log records arming, disarming and writing. Fieldscope has no user accounts, so it does **not** show which person did it.
