![Logo](admin/aquamedic-smartdrift.png)

# ioBroker.aquamedic-smartdrift

**Tests:** ![Test and Release](https://github.com/ThorstenBoettler/ioBroker.aquamedic-smartdrift/workflows/Test%20and%20Release/badge.svg)

## Aqua Medic SmartDrift adapter for ioBroker

Local control of an **Aqua Medic SmartDrift** aquarium current pump from ioBroker: directly in the home
network, without cloud, app account or 0-10 V cable. The Aqua Medic app keeps working alongside.

> Unofficial community project, not affiliated with, endorsed or supported by Aqua Medic. "Aqua Medic",
> "SmartDrift" and "EcoDrift" are product names of the manufacturer and are used only to say which devices
> this adapter talks to.

**Status: tested on a real SmartDrift 7.1.** Control, schedule, feed and rinse program work on the pump, see
[Tests on a real pump](#tests-on-a-real-pump) for the details and for what is tested only with the pump simulator
included in this repository.

## Supported devices

Pumps of the manufacturer [Aqua Medic](https://www.aqua-medic.de), product page of the
[SmartDrift x.1 series](https://www.aqua-medic.de/de/Produkte/SmartDrift-x1-series~p3988).

| Device | Status |
|---|---|
| SmartDrift x.1 | target device; tested on a SmartDrift 7.1 (Wi-Fi module firmware 04020B25) |
| EcoDrift x.3 | same product key and protocol; the protocol was confirmed on EcoDrift 4.3 and 8.3 (Wi-Fi module 04020B25) by [aquamedic-local](https://github.com/patrickk88/aquamedic-local) |

SmartDrift x.1 and EcoDrift x.3 share the Gizwits product key `63632f4902094055ab3fd994c0d612fa`. For
other product keys the adapter reads the pump but never writes.

### Tests on a real pump

Done on 2026-12-17 and 2026-12-18 on a SmartDrift 7.1 in a running aquarium. The values the pump reported were
compared with what the pump and its controller did.

| Tested | Result |
|---|---|
| Passcode, login, module info, status | works, the values match the pump |
| Connection | stayed up overnight, after the Wi-Fi was set up as described [below](#the-adapter-does-not-connect) |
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

Not tested on a real pump, only with the simulator: linkage (needs a second pump), the other fault messages, and a
program that ends while the adapter is stopped.

## Requirements

- Node.js 22 or newer
- js-controller 6.0.11 or newer, admin 7.6.20 or newer
- The pump in a 2.4 GHz Wi-Fi that ioBroker can reach (TCP 12416)

## How it works

The Wi-Fi module of the pump runs Gizwits firmware and speaks a small LAN protocol, the same one the app
uses at home: UDP 12414 to find pumps, TCP 12416 to control them. The adapter keeps one connection open,
pings every 4 s and reconnects after 20 s without answer (waiting 5 to 60 s between attempts). The pump
reports every change by itself, so there is no polling.

Writes are sent one at a time; each waits for the status the pump reports afterwards. When the
connection drops, pending writes are discarded, not sent later. If the pump sends a status block of
another length than expected, nothing is written and the raw data goes to the log.

## Configuration

One instance per pump.

- **IP address of the pump**: pumps found in the network are offered; any address can be typed. A fixed
  address in the router is recommended.
- **Passcode**: press *Fetch passcode and test connection*; the passcode comes from the pump itself. If
  the pump refuses ("not in binding mode"), power-cycle it or press its Wi-Fi button briefly and try again
  within a few minutes. Once stored, the passcode stays valid. If the pump hands out a new passcode later,
  the adapter stores it (the instance restarts once).
- **Programs**: flow and duration of the feed program (default 30 % for 10 min) and the rinse program
  (default 75 % for 15 min).
- **TCP port** (expert mode): 12416; change only for tests with the simulator.

Every device in the same network can control the pump. A separate IoT Wi-Fi that ioBroker can reach is a
good idea.

### The adapter does not connect

When the log says `no connection within 8000 ms` or the connection is lost again and again although the router
shows the pump with a good signal, ping the pump. If many pings get no answer, the fault is in the Wi-Fi between
access point and pump, not in the adapter:

- The Wi-Fi module only knows 2.4 GHz. Put the pump into a Wi-Fi with 2.4 GHz.
- UniFi: switch on *Enhanced IoT Connectivity* for this Wi-Fi. At one SmartDrift 7.1 the pump reconnected right
  away and the connection then stayed up overnight; before, most pings were lost at times.
- ioBroker must be allowed to reach the pump when the two are in different networks (TCP 12416). Finding pumps
  works only within one network, so type the IP address.

## States

| State | Type | Meaning |
|---|---|---|
| `info.connection` | boolean | connected to the pump |
| `info.module`, `info.firmware`, `info.productKey` | string | Wi-Fi module |
| `info.lastStatus` | time | last status from the pump |
| `control.power` | boolean | pump on/off |
| `control.mode` | number | 0 classic, 1 sine, 2 random, 3 constant |
| `control.waveForm` | number | 0 pulse, 1 cross-flow |
| `control.flow` | % | flow, how strong the pump runs, 30-100 |
| `control.frequency` | % | how fast the pulses follow each other in the wave modes, 5-100; low values give slow, clearly noticeable pulses |
| `control.feed` | boolean | the pump's own feed pause; **it stops the pump completely** |
| `control.feedTime` | min | duration of the pump's own feed pause, 1-60 |
| `control.timer` | boolean | the pump runs its own 48-slot schedule |
| `control.linkage` | number | 0 independent, 1 master, 2 slave |
| `schedule.slots` | JSON | the schedule stored in the pump, see [Schedule](#schedule); writing replaces it |
| other `schedule.*` | read only | what the pump's schedule does now |
| `faults.overcurrent`, `faults.overvoltage`, `faults.overtemperature`, `faults.undervoltage`, `faults.lockedRotor`, `faults.dryRun`, `faults.moduleLink` | boolean | fault flags of the pump |
| `faults.any`, `faults.list` | boolean, text | any fault, and which |
| `programs.feed`, `programs.rinse` | boolean | start (true) or end early (false) a program |
| `programs.active`, `programs.endsAt` | text, time | running program and its end |
| `programs.saved` | JSON | values that come back after the program |

Write `control.*` with `ack: false`; the adapter sets `ack: true` with the value the pump reports.

### Schedule

The pump stores a schedule of up to 48 entries and runs it by itself while `control.timer` is on, also without
ioBroker.

The easiest way to change it is the table in the tab *Schedule* of the instance settings: *Load from the pump*, change
the rows, *Write to the pump*. The instance must be running and connected. The table belongs to the pump, not to the
settings: saving the settings does not send it. After loading and writing, the tab warns about times without an entry.

Scripts use `schedule.slots`, which shows the schedule as a JSON list. Write a new list to replace the whole schedule,
`[]` empties it:

```json
[
    { "start": "00:00", "end": "07:00", "mode": "constant", "flow": 30 },
    { "start": "07:00", "end": "12:00", "mode": "sine", "flow": 60, "frequency": 40, "waveForm": "pulse" },
    { "start": "12:00", "end": "12:10", "mode": "feed", "feedTime": 10 },
    { "start": "12:10", "end": "22:00", "mode": "random", "flow": 70, "frequency": 50 },
    { "start": "22:00", "end": "23:59", "mode": "constant", "flow": 30 }
]
```

- `mode`: `classic`, `sine`, `random`, `constant`, `feed` (feed pause) or `off` (stops the pump).
- Wave modes need `flow` (30-100 %). `frequency` (5-100 %, default 100) and `waveForm` (`pulse` or `crossflow`,
  default `pulse`) are optional. `feed` needs `feedTime` (1-60 min).
- Entries must not overlap or cross midnight; split a night into two entries. The whole day is `00:00` to `24:00`.
- The adapter checks the list before it sends anything. When something is wrong, the reason is in the log and the
  state shows the schedule of the pump again. `slot` is the place in the pump, the adapter assigns it by start time.
- **The pump stands still at times without an entry** (seen on a SmartDrift 7.1). Let the entries follow each other
  without gaps. The last entry ends at 23:59 at the latest; whether the pump stops for the minute until midnight is
  not checked.
- A `feed` entry stops the pump until the entry ends, also when `feedTime` is shorter (seen on a SmartDrift 7.1). So
  make the entry as long as the feed pause.
- The times follow the clock of the pump, which the adapter can neither read nor set.

### Programs

`programs.feed` keeps the water moving gently while the animals are fed. Do not mix it up with `control.feed`, the
pump's own feed pause, which stops the pump completely.

A program switches off the pump's schedule and its feed pause, switches the pump on and runs it constant
at the configured flow. When the time is over (or the program state is set to false), the values from
before come back one by one: wave mode, flow and frequency, power, schedule. Restoring is needed because
the pump does not bring back the manual flow by itself when its schedule is switched off.

The values from before are stored in `programs.saved` before anything is changed, so they also come back
after a restart of the adapter or a lost connection. Starting the other program while one runs keeps the
values from before the first one. Changes made by hand during a program are overwritten when it ends.

## Known behaviour of the pump

Found on EcoDrift pumps by aquamedic-local:

- A write that changes only the flow is ignored; the adapter always sends the frequency along.
- The minimum flow is 30 %; the pump raises lower values. The adapter logs a warning when the pump reports
  another value than written.
- Switching the schedule off does not bring back the earlier manual flow.
- The built-in feed pause stops the pump completely.

Found on a SmartDrift 7.1:

- The flow cannot be set below 30 % and the frequency not below 5 %. The adapter raises lower values to these
  limits before it sends them.
- After a write the pump can report the old value once more before it stays at the new one. The adapter holds
  back a status that contradicts a write just confirmed for up to 1.5 s, so the states do not jump back.
- The pump runs its schedule on time to the minute. `control.flow` follows the schedule then, `control.mode`,
  `control.waveForm` and `control.frequency` keep the manual values; see `schedule.*` for what the pump does.
- During `feed`, `off` and gaps in the schedule the pump stands still, but `control.flow` shows 30 % and `control.power`
  stays on.

## Development

Tests, the pump simulator and the read-only check of a real pump are described in [DEVELOPMENT.md](DEVELOPMENT.md).

## Use at your own risk

This software controls a pump that keeps a tank alive. A bug, a wrong script or a lost network connection
can stop the flow. Watch the tank after installing or updating, keep the pump's own settings sensible, and
do not let scripts switch the pump off without a limit you have checked.

## Changelog

<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**

- (ThorstenBoettler) Names and descriptions of all objects are translated into all languages of ioBroker; objects of earlier versions get the missing languages, names changed by the user stay

### 1.1.1 (2026-12-18)

- (ThorstenBoettler) All timers of the adapter run through ioBroker, so none is left when the instance stops
- (ThorstenBoettler) The pump simulator and the read-only check of a pump are no longer part of the npm package; they stay in the repository
- (ThorstenBoettler) The description of the adapter is translated into all languages of ioBroker
- (ThorstenBoettler) New icon without the lettering of the manufacturer

### 1.1.0 (2026-12-18)

- (ThorstenBoettler) The schedule table warns about gaps, because the pump stands still at times without an entry
- (ThorstenBoettler) `schedule.feedTime` shows the duration and `schedule.flow` 0 % during a feed pause of the schedule

### 1.0.0 (2026-12-18)

- (ThorstenBoettler) Protocol module ported from aquamedic-local, connection client with reconnect and write queue, pump simulator
- (ThorstenBoettler) Adapter with control, schedule, fault and program states, discovery and passcode fetching in the settings
- (ThorstenBoettler) Feed and rinse programs that bring back the values from before, also after a restart
- (ThorstenBoettler) The schedule of the pump can be edited as a table in the settings or written as JSON in `schedule.slots`
- (ThorstenBoettler) Flow starts at 30 % and frequency at 5 %, the limits of the pump; lower values are raised
- (ThorstenBoettler) States no longer jump back for a moment when the pump reports the old value once more after a write
- (ThorstenBoettler) The settings are translated into all languages of ioBroker

Older changes are in [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

## License

MIT License

Copyright (c) 2026 ThorstenBoettler <thorsten.boettler@freenet.de>

Parts are ported from [aquamedic-local](https://github.com/patrickk88/aquamedic-local) by patrickk88, also under
the MIT License. Its copyright notice and license text are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
