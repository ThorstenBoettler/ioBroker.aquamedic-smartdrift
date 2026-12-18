'use strict';

/**
 * The commands `onMessage` answers; `write` = it changes something.
 *
 * @type {{command: string, write: boolean}[]}
 */
const COMMANDS = [
    { command: 'help', write: false },
    { command: 'discover', write: false },
    { command: 'probe', write: false },
    { command: 'loadSchedule', write: false },
    { command: 'writeSchedule', write: true },
];

const HELP = `ioBroker.aquamedic-smartdrift: controls one Aqua Medic SmartDrift (or EcoDrift) aquarium current pump per
instance over the local network, without cloud. The pump is controlled by writing states, not by messages.

Commands (sendTo aquamedic-smartdrift.0):
- help {}: this text; answer {help, commands}
- discover, probe, loadSchedule, writeSchedule: for the settings, not for agents (use schedule.slots)

States (aquamedic-smartdrift.0.*):
- control.power (boolean), control.mode (0 classic, 1 sine, 2 random, 3 constant), control.waveForm (0 pulse,
  1 cross-flow), control.flow (30-100 %, how strong the pump runs), control.frequency
  (5-100 %, how fast the pulses follow each other in the wave modes), control.feed (the pump's
  own feed pause, stops it completely), control.feedTime (1-60 min), control.timer (pump runs its own schedule),
  control.linkage (0 independent, 1 master, 2 slave). Write with ack=false; the adapter sets ack=true when the pump
  reports the value. Only one change is sent at a time.
- schedule.slots (JSON text): the schedule stored in the pump, a list of up to 48 entries like
  {"start":"08:00","end":"12:00","mode":"sine","flow":60,"frequency":40,"waveForm":"pulse"}; modes off, classic, sine,
  random, constant (flow 30-100, frequency 5-100, waveForm pulse or crossflow) and feed (feedTime 1-60 min instead).
  Writing replaces the whole schedule; entries must not overlap or cross midnight. It runs while control.timer is true.
- programs.feed / programs.rinse (boolean): true runs the pump constant at a reduced / high flow for the configured
  minutes, then the values from before come back; false ends the program early. programs.active, programs.endsAt.
- faults.* (boolean, read only), faults.any, faults.list; info.connection.

How to talk to the user:
- The pump keeps fish alive. Switch it off (control.power=false) or start the pump's own feed pause (control.feed) only
  on the user's explicit request, and say that the flow stops. Prefer programs.feed for feeding.
- Report flow and frequency in %, modes and wave forms by name.`;

module.exports = { COMMANDS, HELP };
