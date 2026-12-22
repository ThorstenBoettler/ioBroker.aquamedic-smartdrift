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
| `lib/settings.js` | limits and defaults of the numbers in the settings |
| `lib/objects.js` | objects and state values |
| `lib/schedule-table.js` | the schedule table of the settings |
| `tools/simulator.js` | `PumpSimulator`: a fake pump with the known behaviour of the real one |
| `tools/simulator-cli.js` | the simulator on the command line |
| `tools/probe.js` | read-only check of a real pump |
| `tools/node-timers.js` | the timers of Node.js for the tools and tests; the adapter passes its own timers |

The files in `tools/` are not part of the npm package. Run them from a clone of the repository.

## Connection and protocol

The Wi-Fi module of the pump runs Gizwits firmware and speaks a small LAN protocol, the same one the app
uses at home: UDP 12414 to find pumps, TCP 12416 to control them. The adapter keeps one connection open,
pings every 4 s and reconnects after 20 s without answer (waiting 5 to 60 s between attempts). The pump
reports every change by itself, so there is no polling.

Writes are sent one at a time; each waits for the status the pump reports afterwards. When the
connection drops, pending writes are discarded, not sent later. If the pump sends a status block of
another length than expected, nothing is written and the raw data goes to the log.

Starting or stopping a program takes several writes. `ProgramRunner` runs these jobs one after another; a start that
was stopped or replaced meanwhile gives up before its next write.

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

## Tests on a real pump

Done on 2026-12-17 and 2026-12-18 on a SmartDrift 7.1 in a running aquarium. The values the pump reported were
compared with what the pump and its controller did.

| Tested | Result |
|---|---|
| Passcode, login, module info, status | works, the values match the pump |
| Connection | stayed up overnight, after the Wi-Fi was set up as described [in the README](README.md#the-adapter-does-not-connect) |
| Power, wave form, feed pause of the pump | work |
| Flow, frequency, constant flow, classic, sine and random wave | work, the pump confirms a write in less than 0.5 s |
| Write the schedule, read it back | identical, also while the schedule runs |
| Schedule table of the settings: load, change, write | works, the pump stored the changed schedule |
| Run the schedule: sine, random with cross-flow, feed, off, constant | every change on time to the minute, the pump did what the entry says |
| Clock of the pump | right to the second, local time |
| Feed program, ended early | constant 30 %, then back to the values from before |
| Rinse program, ended by itself | constant 75 % for 15 min, then back to the values from before |
| Feed program while the schedule runs | switches the schedule off and on again afterwards |
| Restart of the adapter during the feed program | the program goes on and brings back the schedule |
| Pump without power for a short time | the adapter reconnects by itself; schedule and clock of the pump are still right |
| Fault messages | undervoltage, reported while the pump lost its power |

Not tested on a real pump, only with the simulator: linkage (needs a second pump), the other fault messages, a
program that ends while the adapter is stopped, and a program that is stopped or replaced while it is starting.
