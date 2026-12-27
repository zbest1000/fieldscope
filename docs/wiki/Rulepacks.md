# Rulepacks

Verdicts come from YAML files in `server/rulepacks`. You can edit them or add rules without changing code. Fieldscope includes 121 rules in 22 files.

## Example

```yaml
rulepack: modbus-tcp
rules:
  - id: gateway-answers-slave-dead
    when:
      transport.tcp_connect: success
      response.exception_code: 0x0B
    verdict:
      severity: error
      title: "Gateway reachable, downstream slave not responding"
      detail: >
        A Modbus gateway is replying, but the addressed device behind it
        is offline, mis-wired or set to the wrong unit ID.
      next_steps:
        - "Verify the unit ID matches the device"
        - "Check RS-485 polarity and termination"
```

`rulepack` must match the driver's ID, with two exceptions. `common` is checked before every other rulepack, and `monitor` applies to every protocol's monitor summary.

## How rules are matched

- Rules run from top to bottom. The first match wins, so put specific rules first.
- Add `continue: true` to a rule to keep looking after it matches.
- Every condition under `when` must be true.
- `severity` is `ok`, `info`, `warn` or `error`.

Each condition names a fact by its path. To see the facts available, run **Diagnose** and open that result on the Evidence page.

| Condition | True when the fact |
|---|---|
| `fact: value` | Equals the value |
| `fact: none` | Is missing |
| `fact: { ne: x }` | Does not equal `x` |
| `fact: { gt: 5 }`, also `gte`, `lt`, `lte` | Compares as a number |
| `fact: { in: [a, b] }` | Is one of the values |
| `fact: { any: [a, { gt: 5 }] }` | Meets any of the conditions |
| `fact: { exists: true }` | Is present |
| `fact: { nonempty: true }` | Is a list or text with content |

Use one operator per condition.

## Apply your changes

Restart Fieldscope, or reload without restarting:

```bash
curl -X POST http://localhost:25100/api/rulepacks/reload
```

A file that cannot be parsed is skipped and reported in the console. Upgrades may replace the supplied files, so keep a copy of your changes.
