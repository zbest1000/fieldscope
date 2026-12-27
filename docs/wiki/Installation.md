# Installation

Downloads are on the [releases page](https://github.com/zbest1000/fieldscope/releases). Releases before 1.0 are marked as pre-releases.

| Package | Needs | Best for |
|---|---|---|
| Windows installer | Windows 10 or 11, 64-bit | Most Windows users |
| Portable bundle | Node.js 22.x | Machines with no internet access |
| Install bundle | Node.js 20 or later, npm, and internet access once | Any platform |
| Docker | Docker with Compose | Servers and evaluation |

Fieldscope has no login, so it accepts connections only from the computer it runs on. Read [Security](Security.md) before you change that.

## Windows installer

1. Download `Fieldscope-Setup-<version>.exe` and run it. It installs for the current user, so it does not need administrator rights.
2. Start **Fieldscope** from the Start menu.

A console window opens and your browser goes to `http://localhost:25100`. If the page does not load straight away, wait a moment and refresh. Closing the console window stops Fieldscope.

The installer is not code-signed yet, so Windows SmartScreen may warn you. Uninstalling leaves your saved evidence in place.

## Portable bundle

Choose the file for your system, for example `fieldscope-<version>-portable-linux-x64.tar.gz`. Unpack it and run:

```bash
./fieldscope.sh        # Linux and macOS
fieldscope.cmd         # Windows
```

Then open `http://localhost:25100`.

The bundle includes a database module built for Node.js 22. It will not start on a different major version. If you need another version, use the install bundle.

## Install bundle

Unpack `fieldscope-<version>.tar.gz`, then:

```bash
./install.sh           # downloads dependencies, once
./fieldscope.sh
```

On Windows, use `install.cmd` and `fieldscope.cmd`.

## Docker

From a copy of the repository:

```bash
docker compose up --build
```

Or build and run the image directly:

```bash
docker build -t fieldscope .
docker run -p 127.0.0.1:25100:25100 -v fieldscope-data:/data fieldscope
```

Both accept connections only from the same machine. Keep the `127.0.0.1:` part, because Fieldscope has no login.

Drivers that rely on broadcast, such as DHCP discovery, generally cannot see your physical network from inside Docker's default network.

## Settings

Set these as environment variables before starting.

| Variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Address to listen on. The default accepts this computer only; `0.0.0.0` accepts any. The Docker image sets `0.0.0.0`. |
| `PORT` | `25100` | Web interface and API port. Earlier builds used 5100. |
| `FIELDSCOPE_ALLOWED_HOSTS` | None | Extra host names you open Fieldscope by, separated by commas. See [Security](Security.md#other-websites). |
| `FIELDSCOPE_DATA` | See below | Where evidence is stored |

| Installed with | Default evidence folder |
|---|---|
| Windows installer | `%LOCALAPPDATA%\Fieldscope\data` |
| Portable or install bundle | `data` beside the launcher |
| Docker | The `/data` volume |
| Source | `server/data` |

## Back up or move your data

Stop Fieldscope, then copy the whole evidence folder. It holds a SQLite database and a `blobs` folder of raw captures. If you use OPC UA, it also holds Fieldscope's certificate with its private key, and the list of known servers.
