# Development

## Run from source

You need Node.js 20 or later. CI and releases use Node.js 22.

```bash
git clone https://github.com/zbest1000/fieldscope.git
cd fieldscope
npm run install:all
npm run dev:server     # terminal 1: API on port 25100
npm run dev:client     # terminal 2: interface on port 3100
```

Open `http://localhost:3100`. To run it as users do, use `npm start` and port 25100.

## Test

```bash
npm test
```

The tests run each protocol against a local simulator. They need no hardware or internet access.

## Layout

| Path | Contents |
|---|---|
| `server/index.js` | HTTP API and startup |
| `server/src/drivers` | One file per protocol |
| `server/src/orchestrator` | Sessions, arming, request limits, monitors |
| `server/src/rules`, `server/rulepacks` | Rule engine and rules |
| `server/src/evidence`, `report`, `backup` | Storage, exports and baselines |
| `server/test` | Tests and simulators |
| `client/src` | React interface |
| `docs/wiki` | This documentation |
| `site` | Website |

The [design specification](https://github.com/zbest1000/fieldscope/blob/main/docs/ARCHITECTURE.md) explains the reasoning and the long-term plan. It describes more than is built.

## Add a protocol

1. Create `server/src/drivers/<id>.js`, exporting a `manifest` and `verbs`.
2. Register it in `server/src/drivers/index.js`.
3. Add `server/rulepacks/<id>.yaml`.
4. Add a simulator and tests in `server/test`, including at least one fault.
5. Add it to the [protocol reference](Protocol-Reference.md).

The interface builds the tabs and forms from the manifest, so it needs no changes.

```js
import { makeArtifact } from '../contract/contract.js';

export const manifest = {
  id: 'example',
  display_name: 'Example',
  domain: 'industrial',        // it, industrial, utility, iiot, iot-rf
  transport: ['tcp'],
  default_port: 1234,
  verbs: ['identify', 'diagnose'],
  params: { identify: { timeout: { type: 'number', default: 3000, min: 100, max: 10000 } } },
};

export const verbs = {
  async identify(ctx) {        // ctx: host, port, unitId, params
    return { artifact: makeArtifact({ verb: 'identify', result: { model: 'X1' } }) };
  },
  async diagnose(ctx) {
    return { rulepack: 'example', facts: { reachable: true } };
  },
};
```

## Documentation

Edit the files in `docs/wiki`. When a change reaches `main`, a workflow publishes them to the GitHub wiki and the website. Do not edit the wiki directly, because the next publish overwrites it.

To preview the website:

```bash
cd site && npm ci && npm run build     # writes site/dist
```

## Release

1. Set the same version in the `package.json` files, the health response in `server/index.js`, and the documentation.
2. Push a matching tag, such as `v0.1.0`, or run the **Release** workflow and enter the tag.

The workflow refuses a tag that does not match the root `package.json`.
