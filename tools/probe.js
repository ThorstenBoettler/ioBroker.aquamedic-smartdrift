#!/usr/bin/env node
'use strict';

/*
 * Read-only check of a real pump, for the first test on hardware. Writes nothing.
 *
 *   node tools/probe.js                      search the network (UDP broadcast)
 *   node tools/probe.js <ip> [passcode]      log in, show module info and the decoded status
 *   node tools/probe.js <ip> [passcode] --watch   stay connected and show every status the pump reports
 *   --port <n>                              other TCP port (simulator)
 */

const { probe, discover, PumpClient } = require('../lib/client');
const pr = require('../lib/protocol');
const { NODE_TIMERS } = require('./node-timers');

/** @param {import('../lib/protocol').PumpStatus} s */
function show(s) {
    console.log(
        `  power=${s.power} mode=${pr.WAVE_MODES[s.mode] ?? s.mode} waveForm=${pr.WAVE_FORMS[s.waveForm] ?? s.waveForm} ` +
            `flow=${s.flow} % frequency=${s.frequency} % feed=${s.feed} (${s.feedTime} min) timer=${s.timer} ` +
            `linkage=${pr.LINKAGE[s.linkage] ?? s.linkage} faults=${s.faultList.join(',') || 'none'}`,
    );
    if (s.schedule.length) {
        console.log(`  schedule: ${JSON.stringify(s.schedule)}`);
    }
}

async function main() {
    const argv = process.argv.slice(2);
    const portIdx = argv.indexOf('--port');
    const port = portIdx >= 0 ? Number(argv[portIdx + 1]) : pr.TCP_PORT;
    const args = argv.filter((a, i) => !a.startsWith('--') && (portIdx < 0 || i !== portIdx + 1));
    const watch = argv.includes('--watch');
    const [host, passcode] = args;
    if (!host) {
        console.log('Searching for pumps (3 s) ...');
        const found = await discover({ timeout: 3000, timers: NODE_TIMERS });
        if (!found.length) {
            console.log('No pump answered. Other subnet or broadcast blocked? Then give the IP address.');
        }
        for (const d of found) {
            const known = d.productKey === pr.PRODUCT_KEY ? pr.MODEL_NAME : 'unknown product';
            console.log(`${d.host}  ${known}  mac ${d.mac}  firmware ${d.firmware}  product ${d.productKey}`);
        }
        return;
    }
    const res = await probe(host, { passcode, port, timeout: 8000, timers: NODE_TIMERS });
    console.log(`Connected to ${host}`);
    console.log(
        `  passcode: ${res.offered ? 'handed out by the pump' : 'the given one was accepted'} (${res.passcode})`,
    );
    console.log(`  module ${res.module}, firmware ${res.firmware}, product ${res.productKey}`);
    if (res.productKey !== pr.PRODUCT_KEY) {
        console.log(`  NOTE: not the SmartDrift/EcoDrift product key ${pr.PRODUCT_KEY}`);
    }
    if (res.status) {
        console.log(`  status: ${res.statusLength} bytes, as expected`);
        show(res.status);
    } else {
        console.log(`  status: ${res.statusLength ?? 'none'} bytes, expected ${pr.STATUS_LENGTH}. Raw data:`);
        console.log(`  ${res.raw ?? '-'}`);
    }
    if (!watch) {
        return;
    }
    console.log('Watching, change something in the app or on the pump. Ctrl+C ends.');
    const log = {
        debug: () => {},
        info: (/** @type {string} */ m) => console.log(m),
        warn: (/** @type {string} */ m) => console.log(`WARN ${m}`),
        error: (/** @type {string} */ m) => console.log(`ERROR ${m}`),
    };
    const client = new PumpClient({ host, port, passcode: res.passcode, log, timers: NODE_TIMERS });
    client.on('status', (s, raw) => {
        console.log(`${new Date().toLocaleTimeString()} status (${raw.length} bytes)`);
        show(s);
    });
    client.start();
    process.on('SIGINT', () => {
        client.stop();
        process.exit(0);
    });
}

main().catch(err => {
    console.error(`Failed: ${err.message}`);
    process.exit(1);
});
