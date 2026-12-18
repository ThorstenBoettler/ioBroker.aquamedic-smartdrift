# Development of ioBroker.aquamedic-smartdrift

For users, see [README.md](README.md). This file is for working on the adapter itself.

```sh
npm install
npm run check && npm run lint && npm test && npm run test:integration
```

`npm test` runs the unit tests (`npm run test:unit`, the `*.test.js` files next to the code) and the package tests.
The CI runs `test:unit` and `test:integration` on every supported Node.js version and operating system.

| File | Content |
|---|---|
| `lib/protocol.js` | framing, requests and replies, status decoding, write encoding |
| `lib/client.js` | `PumpClient` (connection, ping watchdog, reconnect, write queue), `probe()`, `discover()` |
| `lib/programs.js` | feed and rinse programs with stored values |
| `lib/objects.js` | objects and state values |
| `lib/schedule-table.js` | the schedule table of the settings |
| `tools/simulator.js` | `PumpSimulator`: a fake pump with the known behaviour of the real one |
| `tools/simulator-cli.js` | the simulator on the command line |
| `tools/probe.js` | read-only check of a real pump |
| `tools/node-timers.js` | the timers of Node.js for the tools and tests; the adapter passes its own timers |

The files in `tools/` are not part of the npm package. Run them from a clone of the repository.

## Pump simulator

```sh
npm run simulator -- --port 12416 --udp-port 12414 --minute-ms 1000
```

Passcode `SIMULATOR1`. Commands on stdin: `status`, `set Flow 50`, `fault dryRun on`, `binding off`,
`drop`, `freeze`, `thaw`, `writes`, `help`, `quit`. Point an instance at the computer running the simulator
to try the adapter without a pump.

## Read-only check of a real pump

```sh
npm run probe                                # search the network
npm run probe -- 192.168.1.50                # log in, show module info and status
npm run probe -- 192.168.1.50 <passcode> --watch   # stay connected, show every change
```

It writes nothing to the pump.
