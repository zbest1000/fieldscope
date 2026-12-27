# HTTP API

The interface uses this API, and so can your scripts. It has no authentication; see [Security](Security.md). It may change before version 1.0.

The base address is `http://localhost:25100/api`. Requests and responses are JSON. Errors return status 400, 403 or 404 with `{ "error": "message" }`. Status 403 means the request came from another website or used an unknown host name; see [Security](Security.md#other-websites).

## Example

```bash
API=http://localhost:25100/api

SESSION=$(curl -s $API/sessions -H 'Content-Type: application/json' \
  -d '{"driverId":"modbus-tcp","host":"127.0.0.1","port":5020}' | jq -r .id)

curl -s -X POST $API/sessions/$SESSION/diagnose | jq '.verdicts'
curl -s $API/sessions/$SESSION/report > report.html
curl -s -X POST $API/sessions/$SESSION/close
```

## System

| Request | Purpose |
|---|---|
| `GET /health` | Version and status |
| `GET /drivers`, `GET /drivers/:id` | Protocols and their parameters |
| `GET /opcua/certificate` | Fieldscope's OPC UA certificate, without its private key |
| `POST /opcua/servers` | Accept a changed server certificate; send the `certificate_change` object from the failed read |
| `GET /rulepacks` | Loaded rulepacks |
| `POST /rulepacks/reload` | Reload rules from disk |

## Sessions

| Request | Purpose |
|---|---|
| `POST /sessions` | Open: `driverId`, `host`, `port`, `unitId`, `operator`, and `settings` for the driver's `connection` fields, such as `{ "slot": 2 }` |
| `GET /sessions` | List sessions |
| `POST /sessions/:id/verb/:verb` | Run `connect`, `identify`, `browse` or `read` with `{ "params": {} }` |
| `POST /sessions/:id/diagnose` | Run a diagnosis |
| `POST /sessions/:id/monitor/start` | Start polling; `cadence` is in milliseconds |
| `POST /monitor/:monitorId/stop` | Stop and save the summary |
| `POST /sessions/:id/close` | Close |

## Writes

| Request | Purpose |
|---|---|
| `POST /sessions/:id/arm` | Arm with `{ "confirm": "ARM" }` |
| `POST /sessions/:id/write/prepare` | Preview; returns a one-time `token` |
| `POST /sessions/:id/write/confirm` | Commit with `{ "token": "…" }` |
| `POST /sessions/:id/disarm` | Disarm |

## Evidence

| Request | Purpose |
|---|---|
| `GET /sessions/:id/artifacts` | Results in a session |
| `GET /artifacts/:id/raw` | Raw capture, if one was stored |
| `GET /sessions/:id/report` | HTML report |
| `GET /sessions/:id/inventory.csv` | Point list |
| `GET /diff?a=:id&b=:id` | Compare two sessions |
| `GET /audit` | Audit log |

## Baselines

| Request | Purpose |
|---|---|
| `POST /sessions/:id/backup` | Save a baseline: `name`, and optional `reads` |
| `GET /backups`, `GET /backups/:id` | List or fetch |
| `GET /backups/:id/export`, `POST /backups/import` | Move between machines |
| `GET /backups/diff?a=:id&b=:id` | Compare |
| `POST /backups/:id/recheck` | Read the device again and compare |
| `POST /backups/:id/watch`, `DELETE /backups/:id/watch` | Start (`interval_s`) or stop a watch |
| `DELETE /backups/:id` | Delete |

## Live events

Socket.IO on the same port sends `artifact`, `monitor`, `arm` and `drift` events.
