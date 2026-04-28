# TON Lang Detector

Small Bun CLI that detects the likely source language of a TON code BOC.

```bash
bun install
bun run detect contract.boc
```

It also accepts base64 or hex input:

```bash
bun run detect te6cck... --format base64
bun run detect b5ee9c... --format hex
```

Use `--json` to see the matched rule, root instructions, and method ids:

```bash
bun run detect contract.boc --json
```

Current labels:

- `Tolk`
- `Tact`
- `FunC`
- `unknown`

Main rules:

- `INMSG_*` anywhere in code => `Tolk`
- method `-1` is exactly `PUSHINT_LONG 65534; THROWANY` => `Tolk`
- `lazy_deployment_completed` get method => `Tact`
- known Tact message-builder, globals-init, huge-opcode-dispatch, or root `POP c3` patterns => `Tact`
- everything else => `FunC`

Dump checks can be run against a local verifier dump database:

```bash
bun run check:dumps -- --db dumps/mainnet/index.sqlite --limit 100
```
