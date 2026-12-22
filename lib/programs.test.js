'use strict';

const assert = require('node:assert/strict');
const { PumpClient } = require('./client');
const { PumpSimulator } = require('../tools/simulator');
const { ProgramRunner, isRecord } = require('./programs');
const { NODE_TIMERS } = require('../tools/node-timers');

const FAST = {
    connectTimeout: 500,
    requestTimeout: 300,
    pingInterval: 50,
    pongTimeout: 300,
    reconnectMin: 50,
    reconnectMax: 200,
    writeTimeout: 500,
    writeSettle: 100,
    staleHold: 100, // shorter than writeTimeout, like the defaults
    timers: NODE_TIMERS,
};
const MINUTE = 20; // ms per program minute

/**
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

/** In-memory store, like the programs.saved state. */
function memoryStore(initial = /** @type {unknown} */ (null)) {
    const store = {
        value: initial,
        saves: 0,
        load: async () => store.value,
        save: async (/** @type {unknown} */ rec) => {
            store.value = rec ? JSON.parse(JSON.stringify(rec)) : null;
            store.saves++;
        },
    };
    return store;
}

describe('programs', function () {
    this.timeout(10000);

    /** @type {PumpSimulator} */
    let sim;
    /** @type {PumpClient} */
    let client;
    /** @type {ProgramRunner | null} */
    let runner = null;
    let port = 0;

    beforeEach(async () => {
        sim = new PumpSimulator({ host: '127.0.0.1', tcpPort: 0, udpPort: null });
        port = (await sim.start()).tcpPort;
        client = new PumpClient({ host: '127.0.0.1', port, ...FAST });
        const first = waitFor(client, 'status');
        client.start();
        await first;
    });

    afterEach(async () => {
        runner?.dispose();
        runner = null;
        client.stop();
        await sim.stop();
    });

    /**
     * @param {ReturnType<typeof memoryStore>} store
     */
    function makeRunner(store) {
        runner = new ProgramRunner({
            client,
            store,
            settings: { feed: { flow: 30, minutes: 10 }, rinse: { flow: 75, minutes: 15 } },
            minuteMs: MINUTE,
            timers: NODE_TIMERS,
        });
        return runner;
    }

    it('runs the feed program constant at 30 % and brings back the values from before', async () => {
        const store = memoryStore();
        const r = makeRunner(store);
        const before = client.status;
        assert.equal(before?.mode, 2);
        assert.equal(before?.flow, 61);

        assert.equal(await r.start('feed'), true);
        assert.equal(sim.status.mode, 3);
        assert.equal(sim.status.flow, 30);
        assert.equal(sim.status.frequency, 100);
        assert.ok(isRecord(store.value), 'stored before anything was changed');
        assert.deepEqual(/** @type {any} */ (store.value).saved, {
            power: true,
            mode: 2,
            flow: 61,
            frequency: 100,
            timer: false,
        });

        const [rec] = await waitFor(r, 'change', v => v === null, 2000);
        assert.equal(rec, null);
        assert.equal(sim.status.mode, 2);
        assert.equal(sim.status.flow, 61);
        assert.equal(store.value, null);
    });

    it('switches the schedule of the pump off and on again', async () => {
        sim.set({ TimerON: true, AutoFlow: 80, AutoFreq: 70 });
        await waitFor(client, 'status', s => s.timer);
        const r = makeRunner(memoryStore());
        await r.start('rinse');
        assert.equal(sim.status.timer, false);
        assert.equal(sim.status.flow, 75);
        await r.stop();
        assert.equal(sim.status.timer, true);
        assert.equal(sim.status.mode, 2);
        assert.equal(sim.status.flow, 61); // manual value restored although "timer off" kept the schedule's flow
    });

    it('switches a pump that was off on and off again', async () => {
        sim.set({ SwitchON: false });
        await waitFor(client, 'status', s => !s.power);
        const r = makeRunner(memoryStore());
        await r.start('feed');
        assert.equal(sim.status.power, true);
        await r.stop();
        assert.equal(sim.status.power, false);
    });

    it('keeps the first saved values when another program starts', async () => {
        const store = memoryStore();
        const r = makeRunner(store);
        await r.start('feed');
        await r.start('rinse');
        assert.equal(sim.status.flow, 75);
        assert.equal(/** @type {any} */ (store.value).program, 'rinse');
        assert.equal(/** @type {any} */ (store.value).saved.flow, 61);
        await r.stop();
        assert.equal(sim.status.flow, 61);
        assert.equal(sim.status.mode, 2);
    });

    it('continues a stored program after a restart', async () => {
        const store = memoryStore({
            program: 'rinse',
            endsAt: Date.now() + 3 * MINUTE,
            saved: { power: true, mode: 1, flow: 50, frequency: 60, timer: false },
        });
        const r = makeRunner(store);
        await r.resume();
        assert.equal(r.active?.program, 'rinse');
        await waitFor(r, 'change', v => v === null, 2000);
        assert.equal(sim.status.mode, 1);
        assert.equal(sim.status.flow, 50);
        assert.equal(sim.status.frequency, 60);
    });

    it('brings back the values of a program that ended while the adapter was stopped', async () => {
        const store = memoryStore({
            program: 'feed',
            endsAt: Date.now() - 1000,
            saved: { power: true, mode: 0, flow: 45, frequency: 80, timer: false },
        });
        const r = makeRunner(store);
        const done = waitFor(r, 'change', v => v === null, 2000);
        await r.resume();
        await done;
        assert.equal(sim.status.mode, 0);
        assert.equal(sim.status.flow, 45);
    });

    it('waits for the connection to bring back the values', async () => {
        const store = memoryStore();
        const r = makeRunner(store);
        await r.start('feed');
        await sim.stop(); // pump gone while the program runs
        sim = new PumpSimulator({ host: '127.0.0.1', tcpPort: port, udpPort: null });
        await new Promise(res => setTimeout(res, 12 * MINUTE)); // program is over meanwhile
        assert.equal(r.pendingRestore, true);
        assert.ok(store.value, 'still stored');
        // the pump comes back with the program values (it kept running constant 30 %)
        sim.raw.Mode = 3;
        sim.raw.Flow = 30;
        const done = waitFor(r, 'change', v => v === null, 3000);
        await sim.start();
        await done;
        assert.equal(sim.status.mode, 2);
        assert.equal(sim.status.flow, 61);
        assert.equal(store.value, null);
    });

    describe('while a program is still starting', () => {
        const KEYS = /** @type {const} */ (['power', 'mode', 'flow', 'frequency', 'timer', 'feed']);
        const pumpValues = () => Object.fromEntries(KEYS.map(key => [key, sim.status[key]]));

        /**
         * Call `action` when the simulator has received that many writes from now on.
         *
         * @param {number} count how many, 0 = at once
         * @param {() => Promise<unknown>} action what to do then
         * @returns {Promise<unknown>} settles with the action
         */
        function afterWrites(count, action) {
            if (!count) {
                return action();
            }
            const target = sim.writes.length + count;
            return new Promise((resolve, reject) => {
                const onWrite = () => {
                    if (sim.writes.length === target) {
                        sim.removeListener('write', onWrite);
                        action().then(resolve, reject);
                    }
                };
                sim.on('write', onWrite);
            });
        }

        // off and with the schedule on: the start needs 4 writes (timer, power, mode, flow)
        beforeEach(async () => {
            sim.set({ SwitchON: false, TimerON: true, AutoFlow: 80, AutoFreq: 70 });
            await waitFor(client, 'status', s => s.timer && !s.power);
        });

        for (const count of [0, 1, 2, 3, 4]) {
            it(`brings back all values when it is stopped after ${count} writes`, async () => {
                const before = pumpValues();
                const store = memoryStore();
                const r = makeRunner(store);
                const started = r.start('feed');
                const [runs] = await Promise.all([started, afterWrites(count, () => r.stop('feed'))]);
                assert.equal(runs, false);
                assert.deepEqual(pumpValues(), before);
                assert.equal(r.active, null);
                assert.equal(store.value, null);
                assert.ok(count === 4 || !sim.writes.some(w => w.changes.Flow === 30), 'the start gave up');
            });

            it(`runs the other program when it is started after ${count} writes`, async () => {
                const before = pumpValues();
                const store = memoryStore();
                const r = makeRunner(store);
                const started = r.start('feed');
                await Promise.all([started, afterWrites(count, () => r.start('rinse'))]);
                assert.deepEqual(pumpValues(), {
                    ...before,
                    power: true,
                    mode: 3,
                    flow: 75,
                    frequency: 70, // left behind by the schedule
                    timer: false,
                });
                assert.equal(r.active?.program, 'rinse');
                assert.equal(/** @type {any} */ (store.value).program, 'rinse');
                await r.stop('rinse');
                assert.deepEqual(pumpValues(), before);
            });
        }

        it('does not stop the other program', async () => {
            const r = makeRunner(memoryStore());
            await Promise.all([r.start('feed'), r.start('rinse'), r.stop('feed')]);
            assert.equal(r.active?.program, 'rinse');
            assert.equal(sim.status.flow, 75);
            await r.stop('feed');
            assert.equal(r.active?.program, 'rinse');
        });

        it('starts again after the values are back when it is switched off and on', async () => {
            const store = memoryStore();
            const r = makeRunner(store);
            const started = r.start('feed');
            await afterWrites(2, () => Promise.all([r.stop('feed'), r.start('feed')]));
            await started;
            assert.equal(r.active?.program, 'feed');
            assert.equal(sim.status.flow, 30);
            const { saved } = /** @type {import('./programs').ProgramRecord} */ (store.value);
            assert.deepEqual(saved, { power: false, mode: 2, flow: 61, frequency: 100, timer: true });
        });

        it('is over at once when the connection is lost, the values come back later', async () => {
            const before = pumpValues();
            const store = memoryStore();
            const r = makeRunner(store);
            const started = r.start('feed');
            await Promise.all([
                assert.rejects(started, /connection lost/),
                afterWrites(2, async () => sim.dropConnections()),
            ]);
            assert.equal(r.active, null);
            assert.ok(isRecord(store.value) && store.value.endsAt <= Date.now(), 'a restart does not continue it');
            await waitFor(r, 'change', v => v === null);
            assert.deepEqual(pumpValues(), before);
            assert.equal(store.value, null);
        });
    });

    it('does not start on a pump of another product', async () => {
        client.stop();
        await sim.stop();
        sim = new PumpSimulator({ host: '127.0.0.1', tcpPort: port, udpPort: null, productKey: 'f'.repeat(32) });
        await sim.start();
        const first = waitFor(client, 'status');
        client.start();
        await first;
        const store = memoryStore();
        const r = makeRunner(store);
        await assert.rejects(() => r.start('feed'), /not supported/);
        assert.equal(r.active, null);
        assert.equal(store.saves, 0);
    });

    it('ignores unreadable stored data', async () => {
        const store = memoryStore({ program: 'party', endsAt: 'soon' });
        const r = makeRunner(store);
        await r.resume();
        assert.equal(r.active, null);
        assert.equal(store.value, null);
    });

    it('refuses unknown programs and a start without connection', async () => {
        const r = makeRunner(memoryStore());
        await assert.rejects(() => r.start('party'), /unknown program/);
        client.stop();
        await assert.rejects(() => r.start('feed'), /not connected/);
    });
});
