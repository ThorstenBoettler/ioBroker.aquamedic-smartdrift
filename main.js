'use strict';

/*
 * Created with @iobroker/create-adapter v4.1.2
 *
 * Local control of one Aqua Medic SmartDrift pump per instance (Gizwits LAN protocol, no cloud).
 */

const utils = require('@iobroker/adapter-core');
const pr = require('./lib/protocol');
const { PumpClient, probe, discover } = require('./lib/client');
const { ProgramRunner, PROGRAM_NAMES } = require('./lib/programs');
const ioPackage = require('./io-package.json');
const { OBJECTS, CONTROL_KEYS, statesFromStatus, missingTranslations } = require('./lib/objects');
const { COMMANDS, HELP } = require('./lib/help');
const { tableValues, scheduleFromRows, errorAnswer } = require('./lib/schedule-table');

/**
 * @param {unknown} value config value
 * @param {number} def default
 * @param {number} min lowest allowed
 * @param {number} max highest allowed
 */
function bounded(value, def, min, max) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

class AquamedicSmartdrift extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    constructor(options) {
        super({
            ...options,
            name: 'aquamedic-smartdrift',
        });
        /** @type {PumpClient | null} */
        this.client = null;
        /** @type {ProgramRunner | null} */
        this.programs = null;
        /**
         * Timers of the adapter for the client and the programs: js-controller clears them when the instance stops.
         *
         * @type {import('./lib/client').Timers}
         */
        this.pumpTimers = {
            setTimeout: (cb, ms) => this.setTimeout(cb, ms),
            clearTimeout: handle => this.clearTimeout(/** @type {ioBroker.Timeout} */ (handle)),
            setInterval: (cb, ms) => this.setInterval(cb, ms),
            clearInterval: handle => this.clearInterval(/** @type {ioBroker.Interval} */ (handle)),
        };
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        await this.setState('info.connection', false, true);
        await this.createObjects();

        const host = String(this.config.host || '').trim();
        if (!host) {
            this.log.warn(
                'No IP address of the pump configured: search for the pump or enter its IP address in the instance settings',
            );
            return;
        }
        const port = bounded(this.config.port, pr.TCP_PORT, 1, 65535);

        const client = new PumpClient({
            host,
            port,
            passcode: this.config.passcode || '',
            log: this.log,
            timers: this.pumpTimers,
        });
        this.client = client;
        client.on('connection', connected => this.onConnection(connected));
        client.on('info', info => void this.onInfo(info));
        client.on('passcode', passcode =>
            this.storePasscode(passcode).catch(err =>
                this.log.warn(`Could not store the passcode in the instance settings: ${err.message}`),
            ),
        );
        client.on('status', status => void this.onStatus(status));

        const programs = new ProgramRunner({
            client,
            log: this.log,
            settings: {
                feed: {
                    flow: bounded(this.config.feedFlow, 30, 0, 100),
                    minutes: bounded(this.config.feedMinutes, 10, 1, 240),
                },
                rinse: {
                    flow: bounded(this.config.rinseFlow, 75, 0, 100),
                    minutes: bounded(this.config.rinseMinutes, 15, 1, 240),
                },
            },
            store: {
                load: async () => {
                    const st = await this.getStateAsync('programs.saved');
                    if (!st || typeof st.val !== 'string' || !st.val) {
                        return null;
                    }
                    try {
                        return JSON.parse(st.val);
                    } catch {
                        return st.val;
                    }
                },
                save: async rec => {
                    await this.setState('programs.saved', rec ? JSON.stringify(rec) : '', true);
                },
            },
            timers: this.pumpTimers,
        });
        this.programs = programs;
        programs.on('change', rec => void this.onProgramChange(rec));
        await programs.resume();
        if (!programs.active) {
            await this.onProgramChange(null);
        }

        this.subscribeStates('control.*');
        this.subscribeStates('schedule.slots');
        this.subscribeStates('programs.feed');
        this.subscribeStates('programs.rinse');
        client.start();
    }

    /** Create the objects of the pump; existing objects are left as the user configured them. */
    async createObjects() {
        for (const obj of OBJECTS) {
            const { _id, ...rest } = obj;
            await this.setObjectNotExistsAsync(_id, /** @type {ioBroker.SettableObject} */ (rest));
        }
        // states that changed since an earlier version created them
        const changed = [...Object.keys(pr.MINIMUM).map(key => `control.${key}`), 'schedule.slots'];
        for (const { _id, common } of OBJECTS.filter(o => changed.includes(o._id))) {
            const { min, write, desc } = /** @type {ioBroker.StateCommon} */ (common);
            const existing = await this.getObjectAsync(_id);
            if (existing && (existing.common.min !== min || existing.common.write !== write)) {
                await this.extendObjectAsync(_id, {
                    common: min === undefined ? { write, desc } : { min, write, desc },
                });
            }
        }
        // names and descriptions in the languages that objects of an earlier version lack
        const stored = await this.getAdapterObjectsAsync();
        for (const { _id, common } of [...ioPackage.instanceObjects, ...OBJECTS]) {
            const obj = stored[`${this.namespace}.${_id}`];
            const update = obj && missingTranslations(common, obj.common);
            if (update) {
                await this.extendObjectAsync(_id, { common: update });
            }
        }
    }

    /**
     * @param {boolean} connected connection state of the pump
     */
    onConnection(connected) {
        this.setState('info.connection', connected, true).catch(err =>
            this.log.debug(`Could not set info.connection: ${err.message}`),
        );
        if (!connected) {
            this.log.debug('pump disconnected');
        }
    }

    /**
     * @param {{module: string, firmware: string, productKey: string}} info module info
     */
    async onInfo(info) {
        try {
            await this.setStateChangedAsync('info.module', info.module, true);
            await this.setStateChangedAsync('info.firmware', info.firmware, true);
            await this.setStateChangedAsync('info.productKey', info.productKey, true);
        } catch (err) {
            this.log.warn(`Could not update the module info: ${err.message}`);
        }
    }

    /**
     * The pump handed out a passcode that differs from the stored one: store it (restarts the instance).
     *
     * @param {string} passcode new passcode
     */
    async storePasscode(passcode) {
        if (passcode === this.config.passcode) {
            return;
        }
        this.log.info('Storing the passcode of the pump in the instance settings, the instance restarts');
        await this.updateConfig({ passcode });
    }

    /**
     * @param {import('./lib/protocol').PumpStatus} status decoded status
     */
    async onStatus(status) {
        try {
            for (const [id, val] of Object.entries(statesFromStatus(status))) {
                await this.setStateChangedAsync(id, val, true);
            }
            await this.setState('info.lastStatus', Date.now(), true);
        } catch (err) {
            this.log.warn(`Could not update the states: ${err.message}`);
        }
    }

    /**
     * @param {import('./lib/programs').ProgramRecord | null} rec running program
     */
    async onProgramChange(rec) {
        try {
            await this.setStateChangedAsync('programs.active', rec ? rec.program : '', true);
            await this.setStateChangedAsync('programs.endsAt', rec ? rec.endsAt : 0, true);
            for (const name of PROGRAM_NAMES) {
                await this.setStateChangedAsync(`programs.${name}`, !!rec && rec.program === name, true);
            }
        } catch (err) {
            this.log.warn(`Could not update the program states: ${err.message}`);
        }
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param {string} id - State ID
     * @param {ioBroker.State | null | undefined} state - State object
     */
    async onStateChange(id, state) {
        if (!state || state.ack) {
            return;
        }
        const local = id.slice(this.namespace.length + 1);
        const [group, key] = local.split('.');
        try {
            if (group === 'control' && CONTROL_KEYS.includes(key)) {
                await this.writeValue(local, key, state.val);
            } else if (local === 'schedule.slots') {
                await this.writeValue(local, 'schedule', state.val);
            } else if (group === 'programs' && PROGRAM_NAMES.includes(key)) {
                await this.switchProgram(key, !!state.val);
            }
        } catch (err) {
            this.log.warn(`${local}: ${err.message}`);
        }
    }

    /**
     * A user command on control.<key> or schedule.slots: send it, then confirm the value the pump reports.
     *
     * @param {string} id state ID without namespace
     * @param {string} key protocol key
     * @param {ioBroker.StateValue} value requested value
     */
    async writeValue(id, key, value) {
        const client = this.client;
        if (!client) {
            throw new Error('no pump configured');
        }
        try {
            const res = await client.write({ [key]: value });
            if (!res.confirmed) {
                this.log.warn(
                    `${id}: the pump reports ${res.differences.map(d => `${d.key}=${JSON.stringify(d.got)}`).join(', ')} instead of the value written`,
                );
            }
            await this.setState(id, statesFromStatus(res.status)[id], true);
        } catch (err) {
            // show the value the pump really has again
            if (client.status) {
                await this.setState(id, statesFromStatus(client.status)[id], true);
            }
            throw err;
        }
    }

    /**
     * @param {string} name program
     * @param {boolean} on start or stop
     */
    async switchProgram(name, on) {
        const programs = this.programs;
        if (!programs) {
            throw new Error('no pump configured');
        }
        try {
            if (on) {
                await programs.start(name);
            } else if (programs.active && programs.active.program === name) {
                await programs.stop();
            }
        } finally {
            await this.setState(`programs.${name}`, !!programs.active && programs.active.program === name, true);
        }
    }

    /**
     * The table of the settings page: load the schedule of the pump or write the rows into the pump.
     *
     * @param {Record<string, unknown>} msg `schedule` = rows to write, missing to load only; `turn` see tableValues()
     * @returns {Promise<Record<string, unknown>>} answer for the settings page
     */
    async scheduleTable({ schedule: rows, turn }) {
        const client = this.client;
        if (!client || !client.status || !client.statusValid) {
            return { error: 'notConnected' };
        }
        if (rows === undefined) {
            return { native: tableValues(client.status.schedule, turn) };
        }
        if (Array.isArray(rows) && !rows.length) {
            return { error: 'empty' }; // most likely not loaded yet
        }
        try {
            const res = await client.write({ schedule: scheduleFromRows(rows) });
            const native = tableValues(res.status.schedule, turn);
            if (!res.confirmed) {
                this.log.warn('schedule: the pump reports another schedule than the one written');
                return { native, result: 'different' };
            }
            return { native, result: res.status.timer ? 'written' : 'writtenTimerOff' };
        } catch (err) {
            this.log.warn(`schedule: ${err.message}`);
            return errorAnswer(err);
        }
    }

    /**
     * Messages from the settings page and from scripts.
     *
     * @param {ioBroker.Message} obj message
     */
    async onMessage(obj) {
        if (typeof obj !== 'object' || !obj.command) {
            return;
        }
        const respond = (/** @type {unknown} */ answer) => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, /** @type {Record<string, unknown>} */ (answer), obj.callback);
            }
        };
        const msg = /** @type {Record<string, unknown>} */ (
            obj.message && typeof obj.message === 'object' ? obj.message : {}
        );
        try {
            switch (obj.command) {
                case 'help':
                    respond({ help: HELP, commands: COMMANDS });
                    break;
                case 'discover': {
                    const found = await discover({ timeout: 3000, timers: this.pumpTimers });
                    respond(
                        found.map(d => ({
                            value: d.host,
                            label: `${d.host} (${d.productKey === pr.PRODUCT_KEY ? pr.MODEL_NAME : 'unknown product'}, ${d.mac})`,
                            noTranslation: true,
                        })),
                    );
                    break;
                }
                case 'probe': {
                    const host = String(msg.host || '').trim();
                    if (!host) {
                        respond({ error: 'Enter the IP address of the pump first' });
                        break;
                    }
                    try {
                        const res = await probe(host, {
                            port: bounded(msg.port, pr.TCP_PORT, 1, 65535),
                            passcode: typeof msg.passcode === 'string' ? msg.passcode : '',
                            timeout: 8000,
                            timers: this.pumpTimers,
                        });
                        const status = res.status
                            ? `pump ${res.status.power ? 'on' : 'off'}, ${pr.WAVE_MODES[res.status.mode]}, flow ${res.status.flow} %`
                            : `no readable status (${res.statusLength ?? 'none'} bytes)`;
                        const known =
                            res.productKey === pr.PRODUCT_KEY
                                ? ''
                                : ` Unknown product ${res.productKey}: nothing will be written.`;
                        respond({
                            native: { passcode: res.passcode },
                            result: `Connected: module ${res.module}, firmware ${res.firmware}, ${status}. ${res.offered ? 'Passcode fetched from the pump' : 'Stored passcode accepted'}, save the settings.${known}`,
                        });
                    } catch (err) {
                        const hint =
                            err.code === 'NEEDS_BINDING'
                                ? 'The pump does not hand out its passcode: power-cycle it or press its Wi-Fi button briefly, then try again within a few minutes.'
                                : err.code === 'LOGIN_REFUSED'
                                  ? 'The pump refused the passcode: empty the passcode field, power-cycle the pump or press its Wi-Fi button, then try again.'
                                  : `No connection to ${host}: ${err.message}`;
                        respond({ error: hint });
                    }
                    break;
                }
                case 'loadSchedule':
                    respond(await this.scheduleTable({ turn: msg.turn }));
                    break;
                case 'writeSchedule':
                    respond(await this.scheduleTable({ turn: msg.turn, schedule: msg.schedule ?? [] }));
                    break;
                default:
                    respond({ error: `Unknown command: ${obj.command}` });
            }
        } catch (err) {
            respond({ error: err.message });
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback - Callback function
     */
    onUnload(callback) {
        try {
            if (this.programs) {
                this.programs.dispose();
            }
            if (this.client) {
                this.client.removeAllListeners();
                this.client.stop();
            }
            this.setState('info.connection', false, true).catch(() => {
                // the database may be gone already while the instance stops
            });
        } catch (error) {
            this.log.error(`Error during unloading: ${error.message}`);
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    module.exports = options => new AquamedicSmartdrift(options);
} else {
    // otherwise start the instance directly
    new AquamedicSmartdrift();
}
