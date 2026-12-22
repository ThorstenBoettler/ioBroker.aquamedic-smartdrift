const path = require('path');
const { tests } = require('@iobroker/testing');
const { PumpSimulator } = require('../tools/simulator');

const NS = 'aquamedic-smartdrift.0';

/**
 * Poll a state until `pred` is true.
 *
 * @param {any} harness test harness
 * @param {string} id state id without namespace
 * @param {(state: any) => boolean} pred condition
 * @param {number} [ms] timeout
 */
async function waitForState(harness, id, pred, ms = 15000) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < ms) {
        last = await harness.states.getStateAsync(`${NS}.${id}`);
        if (last && pred(last)) {
            return last;
        }
        await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`${id} did not reach the expected value, last: ${JSON.stringify(last)}`);
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Against the pump simulator', getHarness => {
            /** @type {any} */
            let harness;
            /** @type {PumpSimulator} */
            let sim;

            before(async function () {
                this.timeout(60000);
                harness = getHarness();
                sim = new PumpSimulator({ host: '127.0.0.1', tcpPort: 0, udpPort: null, minuteMs: 300 });
                const { tcpPort } = await sim.start();
                await harness.changeAdapterConfig('aquamedic-smartdrift', {
                    native: { host: '127.0.0.1', port: tcpPort, passcode: 'SIMULATOR1', feedMinutes: 2 },
                });
                // as created by a version that did not know the minimum, renamed by the user
                await harness.objects.setObjectAsync(`${NS}.control.frequency`, {
                    type: 'state',
                    common: {
                        name: 'My frequency',
                        type: 'number',
                        role: 'level',
                        read: true,
                        write: true,
                        min: 0,
                        max: 100,
                        unit: '%',
                    },
                    native: {},
                });
                await harness.objects.setObjectAsync(`${NS}.schedule.slots`, {
                    type: 'state',
                    common: { name: 'Time slots', type: 'string', role: 'json', read: true, write: false },
                    native: {},
                });
                // names in two languages, as created by version 1.1.1 and earlier, one changed by the user
                await harness.objects.setObjectAsync(`${NS}.control.power`, {
                    type: 'state',
                    common: {
                        name: { en: 'Pump on', de: 'Pumpe an' },
                        type: 'boolean',
                        role: 'switch.pump',
                        read: true,
                        write: true,
                    },
                    native: {},
                });
                await harness.objects.setObjectAsync(`${NS}.control.waveForm`, {
                    type: 'state',
                    common: {
                        name: { en: 'Wave form', de: 'Meine Wellenform' },
                        type: 'number',
                        role: 'level',
                        read: true,
                        write: true,
                        min: 0,
                        max: 1,
                    },
                    native: {},
                });
                await harness.startAdapterAndWait(true);
            });

            after(async () => {
                await sim.stop();
            });

            it('connects and shows the status of the pump', async function () {
                this.timeout(30000);
                await waitForState(harness, 'info.connection', s => s.val === true);
                await waitForState(harness, 'control.flow', s => s.val === 61 && s.ack === true);
                const mode = await waitForState(harness, 'control.mode', s => s.ack === true);
                if (mode.val !== 2) {
                    throw new Error(`mode ${mode.val}`);
                }
                await waitForState(harness, 'info.firmware', s => s.val === '04020B25');
                await waitForState(harness, 'faults.any', s => s.val === false);
            });

            it('updates objects of an earlier version and keeps the rest', async () => {
                const { common } = await harness.objects.getObjectAsync(`${NS}.control.frequency`);
                if (common.min !== 5 || common.max !== 100 || common.name !== 'My frequency') {
                    throw new Error(`control.frequency: ${JSON.stringify(common)}`);
                }
                const slots = await harness.objects.getObjectAsync(`${NS}.schedule.slots`);
                if (slots.common.write !== true || slots.common.name !== 'Time slots') {
                    throw new Error(`schedule.slots: ${JSON.stringify(slots.common)}`);
                }
                const power = await harness.objects.getObjectAsync(`${NS}.control.power`);
                if (Object.keys(power.common.name).length !== 11 || power.common.name.fr !== 'Pompe en marche') {
                    throw new Error(`control.power: ${JSON.stringify(power.common.name)}`);
                }
                const waveForm = await harness.objects.getObjectAsync(`${NS}.control.waveForm`);
                const name = waveForm.common.name;
                if (Object.keys(name).length !== 11 || name.de !== 'Meine Wellenform' || name.pl !== 'Kształt fali') {
                    throw new Error(`control.waveForm: ${JSON.stringify(name)}`);
                }
            });

            it('writes a value and confirms it with ack', async function () {
                this.timeout(30000);
                await harness.states.setStateAsync(`${NS}.control.flow`, { val: 50, ack: false });
                await waitForState(harness, 'control.flow', s => s.val === 50 && s.ack === true);
                if (sim.status.flow !== 50 || sim.status.frequency !== 100) {
                    throw new Error(`simulator has flow ${sim.status.flow}, frequency ${sim.status.frequency}`);
                }
            });

            it('writes the schedule and shows the one of the pump again after a wrong one', async function () {
                this.timeout(30000);
                const id = `${NS}.schedule.slots`;
                const wanted = [{ start: '08:00', end: '20:00', mode: 'sine', flow: 60, frequency: 40 }];
                await harness.states.setStateAsync(id, { val: JSON.stringify(wanted), ack: false });
                const st = await waitForState(harness, 'schedule.slots', s => s.ack && String(s.val).includes('sine'));
                const pump = JSON.stringify(sim.status.schedule);
                if (st.val !== pump || sim.status.schedule.length !== 1) {
                    throw new Error(`state ${st.val}, simulator ${pump}`);
                }
                await harness.states.setStateAsync(id, { val: '[{"start":"8 Uhr"}]', ack: false });
                await waitForState(harness, 'schedule.slots', s => s.ack === true && s.val === pump);
            });

            it('shows a value changed on the pump', async function () {
                this.timeout(30000);
                sim.set({ Mode: 1 });
                await waitForState(harness, 'control.mode', s => s.val === 1 && s.ack === true);
                sim.setFault('lockedRotor', true);
                await waitForState(harness, 'faults.lockedRotor', s => s.val === true);
                await waitForState(harness, 'faults.any', s => s.val === true);
                sim.setFault('lockedRotor', false);
                await waitForState(harness, 'faults.any', s => s.val === false);
            });

            it('runs the feed program and brings back the values', async function () {
                this.timeout(30000);
                await harness.states.setStateAsync(`${NS}.programs.feed`, { val: true, ack: false });
                await waitForState(harness, 'programs.active', s => s.val === 'feed');
                await waitForState(harness, 'control.mode', s => s.val === 3 && s.ack === true);
                await waitForState(harness, 'control.flow', s => s.val === 30 && s.ack === true);
                const saved = await waitForState(harness, 'programs.saved', s => !!s.val);
                if (JSON.parse(saved.val).saved.flow !== 50) {
                    throw new Error(`saved ${saved.val}`);
                }
                // 2 program minutes of 300 ms in the simulator, but the adapter counts real minutes: stop it
                await harness.states.setStateAsync(`${NS}.programs.feed`, { val: false, ack: false });
                await waitForState(harness, 'programs.active', s => s.val === '');
                await waitForState(harness, 'control.mode', s => s.val === 1 && s.ack === true);
                await waitForState(harness, 'control.flow', s => s.val === 50 && s.ack === true);
                await waitForState(harness, 'programs.saved', s => s.val === '');
            });

            it('brings back the values when a program is stopped while it is starting', async function () {
                this.timeout(30000);
                // the pump confirms the first change late, the command to stop arrives before
                const firstWrite = new Promise(resolve => {
                    sim.once('write', () => {
                        sim.freeze(true);
                        resolve(undefined);
                    });
                });
                await harness.states.setStateAsync(`${NS}.programs.feed`, { val: true, ack: false });
                await firstWrite;
                await harness.states.setStateAsync(`${NS}.programs.feed`, { val: false, ack: false });
                await new Promise(r => setTimeout(r, 300));
                sim.freeze(false);
                sim.set({}); // reports the status
                await waitForState(harness, 'programs.feed', s => s.val === false && s.ack === true);
                await waitForState(harness, 'programs.active', s => s.val === '');
                await waitForState(harness, 'programs.saved', s => s.val === '');
                if (sim.status.mode !== 1 || sim.status.flow !== 50) {
                    throw new Error(`simulator has mode ${sim.status.mode}, flow ${sim.status.flow}`);
                }
            });

            it('answers help and probe', async function () {
                this.timeout(30000);
                await harness.enableSendTo();
                const help = await new Promise(resolve => harness.sendTo(NS, 'help', {}, resolve));
                if (!help || !String(help.help).includes('aquamedic-smartdrift')) {
                    throw new Error(`help: ${JSON.stringify(help)}`);
                }
                const port = (await harness.getAdapterConfig()).native.port;
                const res = await new Promise(resolve =>
                    harness.sendTo(NS, 'probe', { host: '127.0.0.1', port: String(port), passcode: '' }, resolve),
                );
                if (!res || !res.native || res.native.passcode !== 'SIMULATOR1') {
                    throw new Error(`probe: ${JSON.stringify(res)}`);
                }
            });

            it('loads and writes the schedule for the table of the settings', async function () {
                this.timeout(30000);
                const ask = (/** @type {string} */ command, /** @type {object} */ message) =>
                    new Promise(resolve => harness.sendTo(NS, command, message, resolve));
                const loaded = await ask('loadSchedule', { turn: 0 });
                const rows = loaded.native._schedule;
                if (rows.length !== sim.status.schedule.length || loaded.native._scheduleTurn !== 1) {
                    throw new Error(`loadSchedule: ${JSON.stringify(loaded)}`);
                }
                const pump = JSON.stringify(sim.status.schedule);
                for (const [schedule, error] of [
                    [[], 'empty'],
                    [[...rows, ...rows], 'overlap'],
                    [[{ ...rows[0], start: '' }], 'invalid'],
                ]) {
                    const answer = await ask('writeSchedule', { turn: 1, schedule });
                    if (answer.error !== error || JSON.stringify(sim.status.schedule) !== pump) {
                        throw new Error(`writeSchedule, ${error} expected: ${JSON.stringify(answer)}`);
                    }
                }
                const feed = { start: '07:00', end: '7:10', mode: 'feed', feedTime: 10, flow: null };
                const written = await ask('writeSchedule', { turn: 1, schedule: [...rows, feed] });
                const first = sim.status.schedule[0];
                if (written.result !== 'writtenTimerOff' || first.mode !== 'feed' || first.end !== '07:10') {
                    throw new Error(`writeSchedule: ${JSON.stringify(written)}, simulator ${JSON.stringify(first)}`);
                }
                if (!written.native._scheduleGaps.startsWith('00:00-07:00')) {
                    throw new Error(`gaps after writing: ${JSON.stringify(written.native)}`);
                }
                if (written.native._schedule[0].start !== '07:00' || written.native._scheduleTurn !== 0) {
                    throw new Error(`rows after writing: ${JSON.stringify(written.native)}`);
                }
                await waitForState(harness, 'schedule.slots', s => s.ack && String(s.val).includes('feed'));
            });

            it('marks the connection as lost when the pump disappears', async function () {
                this.timeout(30000);
                sim.dropConnections();
                await sim.stop();
                await waitForState(harness, 'info.connection', s => s.val === false);
            });
        });
    },
});
