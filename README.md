# ioBroker.aquamedic_smartdrift

Local control of an **Aqua Medic SmartDrift** pump from ioBroker: over the home network, without
cloud, app account or 0-10 V cable.

> Unofficial community project, not affiliated with Aqua Medic. "Aqua Medic", "SmartDrift" and
> "EcoDrift" are product names of the manufacturer and are used only to say which devices this
> adapter talks to.

**Status: work in progress.** The protocol module, the connection client and a pump simulator exist
and are tested. The ioBroker adapter itself (objects, admin page, programs) is the next step.

## How it works

The Wi-Fi module of the pump runs Gizwits firmware. Besides the cloud, it speaks a small LAN
protocol, the same one the Aqua Medic app uses at home:

- UDP 12414: discovery by broadcast
- TCP 12416: control. Fetch passcode, log in, read module info, read status, then ping every 4 s.
  No answer for 20 s: reconnect after 5 to 60 s.

SmartDrift x.1 and EcoDrift x.3 share the Gizwits product key `63632f4902094055ab3fd994c0d612fa`
and the 393-byte status block. The protocol was confirmed on EcoDrift 4.3 and 8.3 (Wi-Fi module
04020B25) by [aquamedic-local](https://github.com/patrickk88/aquamedic-local); a SmartDrift 7.1 has
not been tested yet.

## Code

| File | Content |
|---|---|
| `lib/protocol.js` | Framing, requests and replies, status decoding, write encoding |
| `lib/client.js` | `PumpClient`: persistent connection with ping watchdog, reconnect and write queue; `probe()`, `discover()` |
| `lib/simulator.js` | `PumpSimulator`: fake pump on TCP/UDP with the known quirks of the real one |
| `bin/simulator.js` | Simulator on the command line |

### Client

```js
const { PumpClient } = require('./lib/client');

const pump = new PumpClient({ host: '192.168.1.50', passcode: storedPasscode, log: adapter.log });
pump.on('connection', connected => {});
pump.on('passcode', passcode => {}); // store it
pump.on('status', status => {}); // {power, mode, flow, frequency, feed, ..., faults, schedule}
pump.start();

const result = await pump.write({ flow: 60 }); // {confirmed, values, status, differences}
```

- Writes are queued and sent one at a time; each waits for the status the pump reports afterwards,
  because the next write is built from that status.
- A flow write always carries the current frequency: the pump ignores a write with flow alone.
- When the connection drops, queued writes are rejected (`code: 'DISCARDED'`), not sent later.
- A status block of another length than 393 bytes blocks every write and goes to the log as raw hex.
- `result.confirmed` is false when the pump reports a different value, e.g. flow 20 % raised to the
  minimum of 30 %; `result.differences` says which.

### Simulator

```sh
npm run simulator -- --port 12416 --udp-port 12414 --minute-ms 1000
```

Passcode `SIMULATOR1`. Commands on stdin: `status`, `set Flow 50`, `fault dryRun on`,
`binding off`, `drop`, `freeze`, `thaw`, `writes`, `help`, `quit`.

It imitates: flow-only writes are ignored, flow below 30 % is raised, the feed pause ends after the
feed time, switching the timer off keeps the schedule's flow, changes are pushed to every client.

## Tests

```sh
npm install
npm test
```

## Safety

This software controls a pump that keeps a tank alive. Every device in the same network can control
the pump; a separate IoT Wi-Fi that ioBroker can reach is a good idea. Use at your own risk
(see the license).

## Changelog

### **WORK IN PROGRESS**

- (ThorstenBoettler) Protocol module ported from aquamedic-local, connection client with reconnect
  and write queue, pump simulator

## License

MIT License, Copyright (c) 2026 ThorstenBoettler. Parts are ported from aquamedic-local
(MIT, Copyright (c) 2026 patrickk88); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
