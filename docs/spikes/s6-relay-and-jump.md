# S6: Reaching workers through the control node

**Question:** can a client (the laptop) reach agents on a worker that only the
control node can reach? Through herdr-core's relaying, or through SSH
`ProxyJump`? (Spec Q6, §7.10.)

**Setup:** a throwaway container `board-spike-worker` on `patika` (Ubuntu
22.04, sshd, herdr-core 0.1.22), published only on `patika`'s
`127.0.0.1:2223`. `patika`'s herdr-core added it as machine `spike-worker`
(`hc machine add --via 'ssh -i … -p 2223 dev@127.0.0.1'`). The laptop can't
reach it directly.

## Control node → worker (what the engine needs)

- ✓ `patika`'s core starts terminals on the worker (`hc run --on spike-worker`).
- ✓ `patika`'s `hc events --label …` delivers the worker's `created`,
  `status`, `turn` and `finished` events live.
- ✓ `patika`'s `hc ls --all` lists the worker's terminals.

## Laptop → worker through `patika`'s core (relay)

| Operation from the laptop | Address `patika/spike-worker/<t>` |
|---|---|
| `hc read` | ✓ works |
| `hc get` | ✓ works (status, labels) |
| `hc send` | ✓ works |
| `hc attach` | ✓ **works**: live, interactive stream over two hops |
| `hc ls` | ✗ worker terminals aren't listed |
| `hc events --terminal` | ✗ no events arrived |
| `hc run --on patika/spike-worker` | ✗ `machine_unknown` |
| Herdr app | ✗ doesn't show the worker's spaces or agents |

So herdr-core relays operations on a **known address** through the control
node, but discovery (listing, events, starting) and the Herdr app stay one hop
deep.

## Laptop → worker with SSH `ProxyJump` (native path)

**Pending.** The laptop logs in to `patika` with a password, not a key. A jump
through `patika` would need the password typed for every connection, and
herdr-core refuses connections that need typed input (`needs_login`). To be
re-run once the laptop has key-based login to `patika`.

## Consequences for the spec

- §7.10's **attach through the engine** can be built directly on herdr-core:
  the engine (on the control node) attaches to the worker's terminal; even a
  laptop client could use `hc attach patika/<worker>/<t>` without the engine.
- The **native path** in the Herdr app still needs the laptop's core to know
  the worker (ProxyJump), because relayed terminals don't appear in the app.
- `board nodes connect` should check for key-based SSH to the control node
  first, and explain how to set it up.
