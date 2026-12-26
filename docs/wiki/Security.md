# Security

## No login

Fieldscope has no accounts, passwords or encryption. **Anyone who can reach its port can use it**, including reading saved evidence and, after arming a session, writing to devices. It listens on every network interface of the computer it runs on.

Until that changes:

- Block port 5100 from other machines with the host firewall.
- With Docker, publish it locally: `-p 127.0.0.1:5100:5100`. The supplied Compose file publishes it on all interfaces.
- To use it from another machine, go through a VPN or SSH tunnel, or a reverse proxy that requires a login.
- Never expose it to the internet.
- Stop it when you are not using it.

## Protecting evidence

The evidence folder can contain addresses, device details, process values and credentials captured in network traffic. It is not encrypted. Store it as you would any sensitive engineering record. Reports hide fields that look like credentials; baselines and raw captures do not.

## Offline use

Fieldscope makes no outside connections of its own. It has no telemetry, licence check or update check, and loads no fonts or scripts from the internet. It contacts only the addresses you enter.

## Using it on a control network

- Get authorisation first. Reads and scans are also traffic, and old or overloaded devices can react badly.
- Prefer a single-device check to a scan.
- Arm a session only when you intend to write, and disarm it afterwards.

## Reporting a vulnerability

Please do not post exploit details in a public issue. If the repository's [Security tab](https://github.com/zbest1000/fieldscope/security) offers private reporting, use it. Otherwise open an issue that asks for a private contact, without the details.
