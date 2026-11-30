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

**Setup:** key-based login from the laptop to `patika` (the laptop first used a
password; herdr-core refuses connections that need typed input). Then on the
laptop:
`hc machine add --name spike-worker --via 'ssh -J erdelyia@patika -i <key> -p 2223 dev@127.0.0.1'`.

- ✓ The laptop's herdr-core connects to the worker through `patika`
  (`spike-worker connected`).
- ✓ A terminal **started by `patika`'s core** on the worker (as the engine
  would, with `--no-parent` and `herdr.space`/`herdr.tab` labels) appears in
  the laptop's `hc ls` and **in the Herdr app**, in its own space, with live
  status (`blocked`, app `fake-agent`).
- ✓ Typing from the laptop goes straight to the worker (`hc send
  spike-worker/t3`).

Both herdr-cores (control node and laptop) see the same terminal on the
worker, so the engine's view and the native view stay consistent.

## Consequences for the spec

- §7.10's **attach through the engine** can be built directly on herdr-core:
  the engine (on the control node) attaches to the worker's terminal; even a
  laptop client could use `hc attach patika/<worker>/<t>` without the engine.
- The **native path** in the Herdr app still needs the laptop's core to know
  the worker (ProxyJump), because relayed terminals don't appear in the app.
- The **native path works** with `ProxyJump` and needs key-based login to the
  control node. `board nodes connect` checks that first and explains how to
  set it up (`ssh-copy-id` needs an interactive terminal for the password).
