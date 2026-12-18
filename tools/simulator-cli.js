#!/usr/bin/env node
'use strict';

/*
 * Simulated SmartDrift pump on the local network, for trying the adapter without hardware.
 *
 *   node tools/simulator-cli.js [--port 12416] [--udp-port 12414] [--host 0.0.0.0]
 *                         [--passcode SIMULATOR1] [--no-binding] [--minute-ms 60000] [--verbose]
 *
 * Commands on stdin: see "help".
 */

const readline = require('node:readline');
const { PumpSimulator } = require('./simulator');
const pr = require('../lib/protocol');

/** @param {string[]} argv */
function parseArgs(argv) {
    /** @type {Record<string, string | boolean>} */
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) {
            continue;
        }
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
            out[key] = next;
            i++;
        } else {
            out[key] = true;
        }
    }
    return out;
}

const HELP = `Commands:
  status                      show the current values
  set <datapoint> <value>     change a value as on the pump, e.g. "set Flow 50", "set Mode 3", "set SwitchON 0"
  fault <name> on|off         ${Object.values(pr.FAULT_KEYS).join(', ')}
  binding on|off              hand out the passcode or not
  drop                        cut every connection (Wi-Fi drop)
  freeze | thaw               stop / resume answering (to test the ping watchdog)
  writes                      list the writes received
  quit
Datapoints: ${pr.SCHEMA.attrs
    .filter(a => !a.name.startsWith('AutoTime') && !a.name.startsWith('Fault'))
    .map(a => a.name)
    .join(', ')}`;

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help || args.h) {
        console.log(
            'node tools/simulator-cli.js [--port 12416] [--udp-port 12414|off] [--host 0.0.0.0] [--passcode SIMULATOR1] [--no-binding] [--minute-ms 60000] [--verbose]',
        );
        console.log(HELP);
        return;
    }
    const verbose = Boolean(args.verbose);
    const stamp = () => new Date().toISOString().slice(11, 19);
    const log = {
        debug: (/** @type {string} */ m) => verbose && console.log(`${stamp()} ${m}`),
        info: (/** @type {string} */ m) => console.log(`${stamp()} ${m}`),
        warn: (/** @type {string} */ m) => console.warn(`${stamp()} WARN ${m}`),
        error: (/** @type {string} */ m) => console.error(`${stamp()} ERROR ${m}`),
    };
    const sim = new PumpSimulator({
        host: typeof args.host === 'string' ? args.host : '0.0.0.0',
        tcpPort: args.port ? Number(args.port) : pr.TCP_PORT,
        udpPort: args['udp-port'] === 'off' ? null : args['udp-port'] ? Number(args['udp-port']) : pr.UDP_PORT,
        passcode: typeof args.passcode === 'string' ? args.passcode : 'SIMULATOR1',
        bindingMode: !args['no-binding'],
        minuteMs: args['minute-ms'] ? Number(args['minute-ms']) : 60000,
        log,
    });
    await sim.start();
    console.log('Type "help" for commands.');

    const show = () => {
        const s = sim.status;
        console.log(
            `power=${s.power} mode=${pr.WAVE_MODES[s.mode]} waveForm=${pr.WAVE_FORMS[s.waveForm]} flow=${s.flow} frequency=${s.frequency} ` +
                `feed=${s.feed} (${s.feedTime} min) timer=${s.timer} linkage=${pr.LINKAGE[s.linkage]} faults=${s.faultList.join(',') || 'none'} ` +
                `clients=${sim.loggedIn.size}`,
        );
    };

    const shutdown = async () => {
        await sim.stop();
        process.exit(0);
    };
    // stdin may be closed (service, background job): the simulator keeps running then
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
        const [cmd, a, b] = line.trim().split(/\s+/);
        try {
            switch (cmd) {
                case '':
                case undefined:
                    break;
                case 'help':
                    console.log(HELP);
                    break;
                case 'status':
                    show();
                    break;
                case 'set':
                    sim.set({ [a]: Number(b) });
                    show();
                    break;
                case 'fault':
                    sim.setFault(a, b === 'on');
                    show();
                    break;
                case 'binding':
                    sim.setBindingMode(a === 'on');
                    console.log(`binding mode ${a === 'on' ? 'on' : 'off'}`);
                    break;
                case 'drop':
                    sim.dropConnections();
                    console.log('connections dropped');
                    break;
                case 'freeze':
                    sim.freeze(true);
                    console.log('frozen: no answers');
                    break;
                case 'thaw':
                    sim.freeze(false);
                    console.log('answering again');
                    break;
                case 'writes':
                    for (const w of sim.writes) {
                        console.log(
                            `${w.applied ? 'applied' : 'IGNORED'} flags=${w.flags} ${JSON.stringify(Object.keys(w.changes))}`,
                        );
                    }
                    break;
                case 'quit':
                case 'exit':
                    void shutdown();
                    break;
                default:
                    console.log(`unknown command "${cmd}", type "help"`);
            }
        } catch (err) {
            console.log(`error: ${/** @type {Error} */ (err).message}`);
        }
    });
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
