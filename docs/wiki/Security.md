# Security

## No login

Fieldscope has no accounts, passwords or encryption. **Anyone who can reach its port can use it**, including reading saved evidence and, after arming a session, writing to devices. By default it accepts connections only from the computer it runs on.

- Leave `HOST` unset unless you need remote access. Setting it to another address, such as `0.0.0.0`, opens Fieldscope to the network, and it logs a warning when it starts.
- With Docker, publish it locally: `-p 127.0.0.1:25100:25100`. The supplied Compose file does this. A plain `-p 25100:25100` opens it to the network. The container always logs the warning, because it has to listen on all of its own interfaces for port mapping to work.
- If you do open it, use the host firewall to limit who can connect. Docker's published ports can bypass host firewall rules.
- To use it from another machine, go through a VPN or SSH tunnel, or a reverse proxy that requires a login.
- Never expose it to the internet.
- Stop it when you are not using it.

Other people logged in to the same computer can still connect.

## Other websites

A web page you visit could try to send requests to Fieldscope on your computer. Fieldscope refuses requests, including live-event connections, that come from any page but its own. It also refuses host names it does not know, which stops a site from pointing its own name at your computer.

`localhost` and IP addresses always work. If you reach Fieldscope by another name, such as a computer name or a reverse proxy's address, list it in `FIELDSCOPE_ALLOWED_HOSTS`, separated by commas:

```bash
HOST=0.0.0.0 FIELDSCOPE_ALLOWED_HOSTS=bench-pc,scope.example.com npm start
```

If the address you open includes a port and a proxy changes the `Host` header, include the port: `scope.example.com:8443`.

This is not a login. It does not stop programs or people who can reach the port.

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
