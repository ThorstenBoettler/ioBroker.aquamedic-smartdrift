'use strict';

/*
 * Timed programs: run the pump constant at a set flow for a while, then bring back the values from
 * before. The values from before are stored (persistently, through `store`) before anything is
 * changed, so they come back after an adapter restart or a lost connection as well.
 */

const { EventEmitter } = require('node:events');
const pr = require('./protocol');

const CONSTANT = pr.WAVE_MODES.indexOf('constant');
const PROGRAM_NAMES = Object.freeze(['feed', 'rinse']);

/**
 * @typedef {object} SavedValues values of the pump before the program
 * @property {boolean} power pump on
 * @property {number} mode wave mode
 * @property {number} flow flow in %
 * @property {number} frequency frequency in %
 * @property {boolean} timer schedule of the pump on
 */

/**
 * @typedef {object} ProgramRecord what is stored while a program runs
 * @property {string} program 'feed' or 'rinse'
 * @property {number} endsAt ms since 1970
 * @property {SavedValues} saved values to bring back
 */

/**
 * @typedef {object} ProgramSetting
 * @property {number} flow flow in % while the program runs
 * @property {number} minutes duration
 */

/**
 * @typedef {object} TimerFunctions
 * @property {(cb: () => void, ms: number) => unknown} setTimeout start a timer
 * @property {(handle: unknown) => void} clearTimeout stop a timer
 */

/**
 * @param {unknown} rec
 * @returns {rec is ProgramRecord}
 */
function isRecord(rec) {
    if (!rec || typeof rec !== 'object') {
        return false;
    }
    const r = /** @type {Record<string, unknown>} */ (rec);
    const s = /** @type {Record<string, unknown>} */ (r.saved);
    return (
        typeof r.program === 'string' &&
        PROGRAM_NAMES.includes(r.program) &&
        typeof r.endsAt === 'number' &&
        !!s &&
        typeof s.power === 'boolean' &&
        typeof s.mode === 'number' &&
        typeof s.flow === 'number' &&
        typeof s.frequency === 'number' &&
        typeof s.timer === 'boolean'
    );
}

/**
 * Runs one program at a time on one pump.
 *
 * Event `change` (record | null) whenever a program starts or ends.
 */
class ProgramRunner extends EventEmitter {
    /**
     * @param {object} options settings
     * @param {import('./client').PumpClient} options.client connection to the pump
     * @param {Record<string, ProgramSetting>} options.settings per program name
     * @param {{load: () => Promise<unknown>, save: (rec: ProgramRecord | null) => Promise<void>}} options.store persistence
     * @param {TimerFunctions} options.timers e.g. the adapter's timer functions
     * @param {import('./client').Logger} [options.log] logger
     * @param {number} [options.minuteMs] length of a minute (shorter in tests)
     */
    constructor(options) {
        super();
        this.client = options.client;
        this.settings = options.settings;
        this.store = options.store;
        this.log = options.log || { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
        if (!options.timers) {
            throw new Error('timers are required');
        }
        this.timers = options.timers;
        this.minuteMs = options.minuteMs || 60000;
        /** @type {ProgramRecord | null} */
        this.record = null;
        /** values must be brought back as soon as the pump can be written */
        this.pendingRestore = false;
        this._restoring = false;
        this._disposed = false;
        /** @type {unknown} */
        this._timer = null;
        this._onStatus = () => {
            if (this.pendingRestore && !this._restoring) {
                this._restoreLater();
            }
        };
        this.client.on('status', this._onStatus);
    }

    /** The running program, or null. */
    get active() {
        return this.record;
    }

    /** After a start of the adapter: continue a stored program, or bring back its values if it is over. */
    async resume() {
        const rec = await this.store.load();
        if (!rec) {
            return;
        }
        if (!isRecord(rec)) {
            this.log.warn(`stored program data not readable, ignored: ${JSON.stringify(rec)}`);
            await this.store.save(null);
            return;
        }
        this.record = rec;
        this.emit('change', rec);
        if (rec.endsAt <= Date.now()) {
            this.log.info(`program "${rec.program}" ended while the adapter was stopped, values are brought back`);
            this._requestRestore();
        } else {
            this.log.info(`program "${rec.program}" continues until ${new Date(rec.endsAt).toLocaleTimeString()}`);
            this._schedule();
        }
    }

    /**
     * Start a program. A running program is replaced; the values from before the first one stay stored.
     *
     * @param {string} name 'feed' or 'rinse'
     */
    async start(name) {
        const setting = this.settings[name];
        if (!PROGRAM_NAMES.includes(name) || !setting) {
            throw new Error(`unknown program "${name}"`);
        }
        const status = this.client.status;
        if (!this.client.connected || !this.client.statusValid || !status) {
            throw new Error('pump not connected');
        }
        if (this._restoring) {
            throw new Error('the values of the last program are being restored, try again in a moment');
        }
        const saved = this.record
            ? this.record.saved
            : {
                  power: status.power,
                  mode: status.mode,
                  flow: status.flow,
                  frequency: status.frequency,
                  timer: status.timer,
              };
        this.record = { program: name, endsAt: Date.now() + setting.minutes * this.minuteMs, saved };
        this.pendingRestore = false;
        await this.store.save(this.record);
        this._schedule();
        this.emit('change', this.record);
        this.log.info(`program "${name}": constant ${setting.flow} % for ${setting.minutes} min`);

        // one change at a time, each confirmed by the pump's status
        const now = () => /** @type {import('./protocol').PumpStatus} */ (this.client.status);
        if (now().feed) {
            await this._write({ feed: false });
        }
        if (now().timer) {
            await this._write({ timer: false });
        }
        if (!now().power) {
            await this._write({ power: true });
        }
        if (now().mode !== CONSTANT) {
            await this._write({ mode: CONSTANT });
        }
        if (now().flow !== setting.flow) {
            await this._write({ flow: setting.flow });
        }
    }

    /** End the running program now and bring back the values from before. */
    async stop() {
        if (!this.record) {
            return;
        }
        this._clearTimer();
        this.log.info(`program "${this.record.program}" stopped`);
        this.pendingRestore = true;
        await this._restore();
    }

    /** Stop the timer (adapter unload). The stored program stays and is continued by resume(). */
    dispose() {
        this._disposed = true;
        this._clearTimer();
        this.client.removeListener('status', this._onStatus);
    }

    _schedule() {
        this._clearTimer();
        if (!this.record) {
            return;
        }
        const ms = Math.max(0, this.record.endsAt - Date.now());
        this._timer = this.timers.setTimeout(() => {
            this._timer = null;
            if (this.record) {
                this.log.info(`program "${this.record.program}" is over`);
            }
            this._requestRestore();
        }, ms);
    }

    _clearTimer() {
        if (this._timer) {
            this.timers.clearTimeout(this._timer);
            this._timer = null;
        }
    }

    _requestRestore() {
        this.pendingRestore = true;
        if (this.client.connected && this.client.statusValid) {
            this._restoreLater();
        } else {
            this.log.info('values are brought back as soon as the pump is connected');
        }
    }

    /** Start _restore() from an event or timer, where nobody awaits it. */
    _restoreLater() {
        this._restore().catch(err => this.log.warn(`values could not be brought back: ${err.message}`));
    }

    /** Bring back the stored values, one change at a time. On a lost connection it is tried again later. */
    async _restore() {
        if (this._restoring || this._disposed || !this.record || !this.pendingRestore) {
            return;
        }
        if (!this.client.connected || !this.client.statusValid || !this.client.status) {
            return; // _onStatus tries again
        }
        this._restoring = true;
        const rec = this.record;
        const s = rec.saved;
        const now = () => /** @type {import('./protocol').PumpStatus} */ (this.client.status);
        try {
            if (now().mode !== s.mode) {
                await this._write({ mode: s.mode });
            }
            if (now().flow !== s.flow || now().frequency !== s.frequency) {
                await this._write({ flow: s.flow, frequency: s.frequency });
            }
            if (now().power !== s.power) {
                await this._write({ power: s.power });
            }
            if (now().timer !== s.timer) {
                await this._write({ timer: s.timer });
            }
            this.record = null;
            this.pendingRestore = false;
            await this.store.save(null);
            this.log.info(`program "${rec.program}" over, values from before are back`);
            this.emit('change', null);
        } catch (err) {
            const e = /** @type {Error & {code?: string}} */ (err);
            if (e.name === 'ProtocolError') {
                this.log.error(
                    `stored values cannot be written (${e.message}), they are dropped: ${JSON.stringify(s)}`,
                );
                this.record = null;
                this.pendingRestore = false;
                await this.store.save(null);
                this.emit('change', null);
            } else {
                this.log.warn(
                    `values could not be brought back yet (${e.message}), trying again when the pump is connected`,
                );
            }
        } finally {
            this._restoring = false;
        }
    }

    /**
     * @param {Record<string, number | boolean>} values one change
     */
    async _write(values) {
        const res = await this.client.write(values);
        if (!res.confirmed) {
            this.log.warn(
                `the pump reports other values than written: ${res.differences.map(d => `${d.key} ${String(d.got)} instead of ${String(d.wanted)}`).join(', ')}`,
            );
        }
        return res;
    }
}

module.exports = { ProgramRunner, PROGRAM_NAMES, isRecord };
