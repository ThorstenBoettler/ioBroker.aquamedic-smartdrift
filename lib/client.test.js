'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const { PumpClient, probe, discover } = require('./client');
const { PumpSimulator } = require('../tools/simulator');
const { NODE_TIMERS } = require('../tools/node-timers');
const pr = require('./protocol');

/** Short timing so reconnects and timeouts happen within a test. */
const FAST = Object.freeze({
    connectTimeout: 500,
    requestTimeout: 300,
    pingInterval: 50,
    pongTimeout: 300,
    reconnectMin: 50,
    reconnectMax: 200,
    writeTimeout: 500,
    writeSettle: 100,
    staleHold: 150,
    timers: NODE_TIMERS,
});

/**
 * Wait for an event whose arguments satisfy `pred`.
 *
 * @param {import('node:events').EventEmitter} emitter
 * @param {string} event
 * @param {(...args: any[]) => boolean} [pred]
 * @param {number} [ms]
 * @returns {Promise<any[]>}
 */
function waitFor(emitter, event, pred = () => true, ms = 3000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            emitter.removeListener(event, on);
            reject(new Error(`no "${event}" within ${ms} ms`));
        }, ms);
        const on = (/** @type {any[]} */ ...args) => {
            if (pred(...args)) {
                clearTimeout(timer);
                emitter.removeListener(event, on);
                resolve(args);
            }
        };
        emitter.on(event, on);
    });
}

/** Collects log lines. */
function memoryLog() {
    /** @type {{level: string, msg: string}[]} */
    const lines = [];
    const add = (/** @type {string} */ level) => (/** @type {string} */ msg) => lines.push({ level, msg });
    return { lines, log: { debug: add('debug'), info: add('info'), warn: add('warn'), error: add('error') } };
}

describe('client against the simulator', function () {
    this.timeout(10000);

    /** @type {PumpSimulator} */
    let sim;
    /** @type {PumpClient | null} */
    let client = null;
    let port = 0;
    let udpPort = 0;

    /**
     * @param {Partial<import('../tools/simulator').SimulatorOptions>} [simOptions]
     */
    async function startSim(simOptions = {}) {
        sim = new PumpSimulator({ host: '127.0.0.1', tcpPort: 0, udpPort: 0, minuteMs: 20, ...simOptions });
        const ports = await sim.start();
        port = ports.tcpPort;
        udpPort = /** @type {number} */ (ports.udpPort);
    }

    /**
     * Start a client and wait for its first status.
     *
     * @param {object} [extra]
     */
    async function connectedClient(extra = {}) {
        client = new PumpClient({ host: '127.0.0.1', port, ...FAST, ...extra });
        const first = waitFor(client, 'status');
        client.start();
        await first;
        return client;
    }

    beforeEach(async () => {
        await startSim();
    });

    afterEach(async () => {
        client?.stop();
        client = null;
        await sim.stop();
    });

    it('fetches the passcode, logs in and reads info and status', async () => {
        client = new PumpClient({ host: '127.0.0.1', port, ...FAST });
        const passcode = waitFor(client, 'passcode');
        const info = waitFor(client, 'info');
        const connection = waitFor(client, 'connection', c => c === true);
        const status = waitFor(client, 'status');
        client.start();
        assert.deepEqual(await passcode, ['SIMULATOR1']);
        assert.deepEqual((await info)[0], { module: '00ESP826', firmware: '04020B25', productKey: pr.PRODUCT_KEY });
        await connection;
        const [s, raw] = await status;
        assert.equal(raw.length, 393);
        assert.equal(s.power, true);
        assert.equal(s.flow, 61);
        assert.equal(s.mode, 2);
        assert.equal(client.connected, true);
        assert.equal(client.statusValid, true);
    });

    it('writes flow together with the current frequency', async () => {
        await connectedClient();
        const res = await client?.write({ flow: 50 });
        assert.equal(res?.confirmed, true);
        assert.deepEqual(res?.values, { flow: 50, frequency: 100 });
        assert.equal(client?.status?.flow, 50);
        assert.deepEqual(Object.keys(sim.writes[0].changes), ['Flow', 'Frequency']);
        assert.equal(sim.raw.Flow, 50);
    });

    it('reports when the pump keeps a different value', async () => {
        await sim.stop();
        await startSim({ minFlow: 40 }); // a pump with a higher minimum than known
        await connectedClient();
        const res = await client?.write({ flow: 35 });
        assert.equal(res?.confirmed, false);
        assert.deepEqual(res?.differences, [{ key: 'flow', wanted: 35, got: 40 }]);
        assert.equal(client?.status?.flow, 40);
    });

    it('raises flow and frequency to the minimum of the pump before sending them', async () => {
        await connectedClient();
        const res = await client?.write({ flow: 0, frequency: 0 });
        assert.equal(res?.confirmed, true);
        assert.deepEqual(res?.values, { flow: 30, frequency: 5 });
        assert.deepEqual(sim.writes[0].changes, { Flow: 30, Frequency: 5 });
    });

    it('sends queued writes one after the other, each on the status before it', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        const results = await Promise.all([
            c.write({ mode: 'constant' }),
            c.write({ power: false }),
            c.write({ frequency: 40 }),
        ]);
        assert.deepEqual(
            results.map(r => r.confirmed),
            [true, true, true],
        );
        assert.equal(sim.writes.length, 3);
        assert.deepEqual(
            sim.writes.map(w => Object.keys(w.changes)),
            [['Mode'], ['SwitchON'], ['Frequency']],
        );
        const s = sim.status;
        assert.equal(s.mode, 3); // not overwritten by the later writes
        assert.equal(s.power, false);
        assert.equal(s.frequency, 40);
    });

    it('takes status pushes of the pump (app, buttons, faults)', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        const pushed = waitFor(c, 'status', s => s.flow === 77);
        sim.set({ Flow: 77 });
        await pushed;
        const fault = waitFor(c, 'status', s => s.faultActive);
        sim.setFault('dryRun', true);
        const [s] = await fault;
        assert.equal(s.faults.dryRun, true);
        assert.deepEqual(s.faultList, ['dryRun']);
    });

    it('does not pass on the old values the pump reports once more after a write', async () => {
        await sim.stop();
        await startSim({ staleMs: 20 });
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        /** @type {number[]} */
        const modes = [];
        c.on('status', s => modes.push(s.mode));
        const res = await c.write({ mode: 'classic' });
        assert.equal(res.confirmed, true);
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.ok(modes.length >= 2);
        assert.deepEqual([...new Set(modes)], [0]);
        assert.equal(c.status?.mode, 0);
    });

    it('builds the next write on the confirmed values, not on old ones reported once more', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        await c.write({ frequency: 20 });
        const before = /** @type {number} */ (sim.raw.Frequency);
        const held = c.status;
        sim._push(pr.SCHEMA.encode({ ...sim.raw, Frequency: 100 })); // old value once more
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(c.status?.frequency, held?.frequency);
        await c.write({ flow: 50 });
        assert.equal(before, 20);
        assert.equal(sim.raw.Frequency, 20);
        assert.equal(sim.raw.Flow, 50);
    });

    it('takes a real change right after a write, only a little later', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        await c.write({ mode: 'classic' });
        const changed = waitFor(c, 'status', s => s.mode === 1);
        sim.set({ Mode: 1 }); // app
        await changed;
        assert.equal(c.status?.mode, 1);
    });

    it('confirms several writes of the same value in quick succession', async () => {
        await connectedClient({ staleHold: 2000 });
        const c = /** @type {PumpClient} */ (client);
        const results = await Promise.all([
            c.write({ mode: 'classic' }),
            c.write({ mode: 'constant' }),
            c.write({ mode: 'sine' }),
        ]);
        assert.deepEqual(
            results.map(r => r.confirmed),
            [true, true, true],
        );
        assert.equal(c.status?.mode, 1);
    });

    it('writes a schedule, confirms it and sends nothing when it is in the pump already', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        const schedule = [
            { start: '08:00', end: '20:00', mode: 'sine', flow: 60, frequency: 40 },
            { start: '20:00', end: '23:59', mode: 'constant', flow: 35 },
        ];
        const res = await c.write({ schedule });
        assert.equal(res.confirmed, true);
        assert.equal(sim.status.schedule.length, 2);
        assert.deepEqual(c.status?.schedule, res.values.schedule);
        assert.equal(sim.status.flow, 61); // nothing else changed
        assert.equal((await c.write({ schedule })).confirmed, true);
        assert.equal(sim.writes.length, 1);
        assert.equal((await c.write({ schedule: [] })).confirmed, true);
        assert.deepEqual(sim.status.schedule, []);
        await assert.rejects(() => c.write({ schedule: [{ start: '08:00' }] }), { name: 'ProtocolError' });
    });

    it('refuses bad values before queueing them', async () => {
        await connectedClient();
        await assert.rejects(() => /** @type {PumpClient} */ (client).write({ flow: 120 }), { name: 'ProtocolError' });
        await assert.rejects(() => /** @type {PumpClient} */ (client).write({ faultActive: false }), {
            name: 'ProtocolError',
        });
        assert.equal(sim.writes.length, 0);
    });

    it('reconnects after the connection drops', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        const down = waitFor(c, 'connection', v => v === false);
        sim.dropConnections();
        await down;
        assert.equal(c.connected, false);
        assert.equal(c.statusValid, false);
        const status = waitFor(c, 'status');
        await waitFor(c, 'connection', v => v === true);
        await status;
        assert.equal(c.statusValid, true);
        const res = await c.write({ frequency: 55 });
        assert.equal(res.confirmed, true);
    });

    it('discards queued writes when the connection drops, and does not send them later', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        sim.freeze(true); // the first write gets no status, so the others stay queued
        const writes = [c.write({ frequency: 11 }), c.write({ frequency: 12 }), c.write({ frequency: 13 })];
        await new Promise(r => setTimeout(r, 30));
        assert.equal(c.pendingWrites, 3);
        sim.dropConnections();
        for (const w of writes) {
            await assert.rejects(w, { code: 'DISCARDED' });
        }
        assert.equal(c.pendingWrites, 0);
        sim.freeze(false);
        await waitFor(c, 'status');
        await new Promise(r => setTimeout(r, 100));
        assert.equal(sim.writes.length, 0);
        assert.equal(sim.raw.Frequency, 100);
    });

    it('refuses to write while not connected', async () => {
        client = new PumpClient({ host: '127.0.0.1', port, ...FAST });
        await assert.rejects(() => /** @type {PumpClient} */ (client).write({ power: true }), {
            code: 'NOT_CONNECTED',
        });
    });

    it('reconnects when the pump stops answering (ping watchdog)', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        const down = waitFor(c, 'connection', v => v === false);
        const t0 = Date.now();
        sim.freeze(true);
        await down;
        assert.ok(Date.now() - t0 >= FAST.pongTimeout - 20, 'not before the pong timeout');
        sim.freeze(false);
        await waitFor(c, 'connection', v => v === true);
    });

    it('keeps retrying with growing delay while the pump is offline', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        await sim.stop();
        /** @type {number[]} */
        const at = [];
        c.on('sessionError', () => at.push(Date.now()));
        await new Promise(r => setTimeout(r, 900));
        assert.ok(at.length >= 4, `only ${at.length} attempts`);
        const gaps = at.slice(1).map((t, i) => t - at[i]);
        assert.ok(gaps[gaps.length - 1] >= gaps[0], `gaps ${gaps.join(',')}`);
        assert.ok(Math.max(...gaps) < FAST.reconnectMax + 150, `gaps ${gaps.join(',')}`);
    });

    it('comes back when the pump is reachable again on the same port', async () => {
        await connectedClient();
        const c = /** @type {PumpClient} */ (client);
        const down = waitFor(c, 'connection', v => v === false);
        await sim.stop();
        await down;
        sim = new PumpSimulator({ host: '127.0.0.1', tcpPort: port, udpPort: null });
        await sim.start();
        await waitFor(c, 'connection', v => v === true);
        await waitFor(c, 'status');
    });

    it('does not write and logs the raw data when the status length differs', async () => {
        await sim.stop();
        await startSim({ statusLength: 392 });
        const { lines, log } = memoryLog();
        client = new PumpClient({ host: '127.0.0.1', port, log, ...FAST });
        const mismatch = waitFor(client, 'statusMismatch');
        client.start();
        const [m] = await mismatch;
        assert.equal(m.length, 392);
        assert.equal(client.statusValid, false);
        assert.equal(client.status, null);
        await assert.rejects(() => /** @type {PumpClient} */ (client).write({ power: false }), { code: 'NO_STATUS' });
        assert.equal(sim.writes.length, 0);
        const warn = lines.find(l => l.level === 'warn' && l.msg.includes('392 bytes instead of 393'));
        assert.ok(warn, 'warning in the log');
        assert.ok(warn.msg.includes(sim.statusBlock().toString('hex')), 'raw data in the log');
    });

    it('needs a stored passcode when the pump is not in binding mode', async () => {
        sim.setBindingMode(false);
        client = new PumpClient({ host: '127.0.0.1', port, ...FAST });
        const needs = waitFor(client, 'sessionError');
        client.start();
        const [err] = await needs;
        assert.equal(err.code, 'NEEDS_BINDING');
        client.stop();

        client = new PumpClient({ host: '127.0.0.1', port, passcode: 'WRONG', ...FAST });
        const refused = waitFor(client, 'sessionError');
        client.start();
        assert.equal((await refused)[0].code, 'LOGIN_REFUSED');
        client.stop();

        await connectedClient({ passcode: 'SIMULATOR1' });
        assert.equal(client?.connected, true);
    });

    it('takes over a new passcode the pump hands out', async () => {
        const { lines, log } = memoryLog();
        client = new PumpClient({ host: '127.0.0.1', port, passcode: 'OLDPASS', log, ...FAST });
        const pc = waitFor(client, 'passcode');
        client.start();
        assert.deepEqual(await pc, ['SIMULATOR1']);
        assert.equal(client.passcode, 'SIMULATOR1');
        assert.ok(lines.some(l => l.msg.includes('new passcode')));
    });

    it('does not write to an unknown product', async () => {
        await sim.stop();
        await startSim({ productKey: '00276aa006684c05805c297f60058c3d' });
        await connectedClient();
        assert.equal(client?.productSupported, false);
        await assert.rejects(() => /** @type {PumpClient} */ (client).write({ power: false }), { code: 'UNSUPPORTED' });
    });

    it('probe() returns passcode, module info and one status', async () => {
        const res = await probe('127.0.0.1', { port, timeout: 1000, timers: NODE_TIMERS });
        assert.equal(res.passcode, 'SIMULATOR1');
        assert.equal(res.offered, true);
        assert.equal(res.productKey, pr.PRODUCT_KEY);
        assert.equal(res.firmware, '04020B25');
        assert.equal(res.statusLength, 393);
        assert.equal(res.status?.flow, 61);
        // nothing stays connected
        await new Promise(r => setTimeout(r, 50));
        assert.equal(sim.sockets.size, 0);
    });

    it('probe() fails clearly without binding mode and passcode', async () => {
        sim.setBindingMode(false);
        await assert.rejects(() => probe('127.0.0.1', { port, timeout: 500, timers: NODE_TIMERS }), {
            code: 'NEEDS_BINDING',
        });
        const res = await probe('127.0.0.1', { port, timeout: 500, passcode: 'SIMULATOR1', timers: NODE_TIMERS });
        assert.equal(res.offered, false);
        assert.equal(res.passcode, 'SIMULATOR1');
    });

    it('probe() fails when nothing listens', async () => {
        const free = await new Promise(resolve => {
            const s = net.createServer().listen(0, '127.0.0.1', () => {
                const p = /** @type {net.AddressInfo} */ (s.address()).port;
                s.close(() => resolve(p));
            });
        });
        await assert.rejects(() =>
            probe('127.0.0.1', { port: /** @type {number} */ (free), timeout: 500, timers: NODE_TIMERS }),
        );
    });

    it('discover() finds the pump by UDP', async () => {
        const found = await discover({ target: '127.0.0.1', port: udpPort, timeout: 300, timers: NODE_TIMERS });
        assert.deepEqual(found, [
            {
                host: '127.0.0.1',
                did: 'SimDid00000000000000SD',
                mac: '02:53:44:00:00:71',
                firmware: '04020B25',
                productKey: pr.PRODUCT_KEY,
            },
        ]);
    });
});
