'use strict';

/*
 * Timed programs: run the pump constant at a set flow for a while, then bring back the values from
 * before. The values from before are stored (persistently, through `store`) before anything is
 * changed, so they come back after an adapter restart or a lost connection as well.
 *
 * Starting, stopping and bringing back the values take several writes each, so they run one after
 * another. A start that is no longer wanted gives up before its next write.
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
        /** the program of `record` did not start, only its stored values are still needed */
        this._startFailed = false;
        /** @type {{name: string} | null} the start asked for last, until it is done or stopped */
        this._starting = null;
        /** @type {Promise<unknown>} end of the queue, never rejects */
        this._queue = Promise.resolve();
        /** jobs in the queue, the running one included */
        this._jobs = 0;
        this._disposed = false;
        /** @type {unknown} */
        this._timer = null;
        this._onStatus = () => {
            if (this.pendingRestore && !this._jobs) {
                this._inBackground(() => this._restore());
            }
        };
        this.client.on('status', this._onStatus);
    }

    /** The running program, or null. */
    get active() {
        return this._startFailed ? null : this.record;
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
            this._inBackground(() => this._end());
        } else {
            this.log.info(`program "${rec.program}" continues until ${new Date(rec.endsAt).toLocaleTimeString()}`);
            this._schedule();
        }
    }

    /**
     * Start a program. A running program is replaced; the values from before the first one stay stored.
     * When the start fails, the program is over at once and what was changed is brought back.
     *
     * @param {string} name 'feed' or 'rinse'
     * @returns {Promise<boolean>} true: the program runs; false: it was stopped or replaced while it was starting
     */
    async start(name) {
        if (!PROGRAM_NAMES.includes(name) || !this.settings[name]) {
            throw new Error(`unknown program "${name}"`);
        }
        this._writableStatus(); // refuse at once, whatever is in the queue
        const request = { name };
        this._starting = request; // from now on a start before this one gives up
        try {
            await this._enqueue(() => this._start(name, () => this._starting === request));
            return this._starting === request;
        } finally {
            if (this._starting === request) {
                this._starting = null;
            }
        }
    }

    /**
     * End the running program now and bring back the values from before. A program that is still
     * starting gives up.
     *
     * @param {string} [name] stop only this program; without a name whichever runs
     */
    async stop(name) {
        const current = this._starting?.name ?? this.record?.program;
        if (!current || (name !== undefined && name !== current)) {
            return;
        }
        this._starting = null;
        await this._enqueue(async () => {
            if (this.record) {
                this.log.info(`program "${this.record.program}" stopped`);
                await this._end();
            }
        });
    }

    /** Stop the timer (adapter unload). The stored program stays and is continued by resume(). */
    dispose() {
        this._disposed = true;
        this._starting = null;
        this._clearTimer();
        this.client.removeListener('status', this._onStatus);
    }

    /**
     * Run a job after the ones already in the queue.
     *
     * @param {() => Promise<void>} job what to do
     * @returns {Promise<void>} settles with the job
     */
    _enqueue(job) {
        this._jobs++;
        const result = this._queue.then(job).finally(() => this._jobs--);
        this._queue = result.catch(() => {}); // the caller handles it, the next job runs anyway
        return result;
    }

    /**
     * Queue a job from an event or timer, where nobody awaits it.
     *
     * @param {() => Promise<void>} job brings back the values
     */
    _inBackground(job) {
        this._enqueue(job).catch(err => this.log.warn(`values could not be brought back: ${err.message}`));
    }

    /**
     * @returns {import('./protocol').PumpStatus} status of the pump, throws when the pump cannot be written
     */
    _writableStatus() {
        const { connected, statusValid, status, productSupported } = this.client;
        if (!connected || !statusValid || !status) {
            throw new Error('pump not connected');
        }
        if (!productSupported) {
            throw new Error('this product is not supported for writing');
        }
        return status;
    }

    /**
     * @param {string} name program
     * @param {() => boolean} wanted false as soon as the program was stopped or another one was started
     */
    async _start(name, wanted) {
        if (!wanted()) {
            return;
        }
        const setting = this.settings[name];
        const { power, mode, flow, frequency, timer } = this._writableStatus();
        const saved = this.record ? this.record.saved : { power, mode, flow, frequency, timer };
        this.record = { program: name, endsAt: Date.now() + setting.minutes * this.minuteMs, saved };
        this.pendingRestore = false;
        this._startFailed = false;
        try {
            await this.store.save(this.record);
            this._schedule();
            this.emit('change', this.record);
            this.log.info(`program "${name}": constant ${setting.flow} % for ${setting.minutes} min`);

            // one change at a time, each confirmed by the pump's status
            await this._change('feed', false, wanted);
            await this._change('timer', false, wanted);
            await this._change('power', true, wanted);
            await this._change('mode', CONSTANT, wanted);
            await this._change('flow', setting.flow, wanted);
        } catch (err) {
            if (!this._disposed) {
                await this._abandon(this.record);
            }
            throw err;
        }
    }

    /**
     * Write one value of a starting program, if it is still wanted and the pump has another one.
     *
     * @param {'feed' | 'timer' | 'power' | 'mode' | 'flow'} key what to change
     * @param {number | boolean} value new value
     * @param {() => boolean} wanted see _start()
     */
    async _change(key, value, wanted) {
        if (wanted() && this.client.status?.[key] !== value) {
            await this._write({ [key]: value });
        }
    }

    /**
     * The start failed: the program does not run, but the pump may have got some of the changes.
     *
     * @param {ProgramRecord} rec what was stored for the program
     */
    async _abandon(rec) {
        this._startFailed = true;
        this.record = { ...rec, endsAt: Date.now() }; // a restart of the adapter must not continue it
        this.emit('change', null);
        await this.store.save(this.record);
        await this._end();
    }

    _schedule() {
        this._clearTimer();
        const rec = this.record;
        if (!rec) {
            return;
        }
        const ms = Math.max(0, rec.endsAt - Date.now());
        this._timer = this.timers.setTimeout(() => {
            this._timer = null;
            this._inBackground(async () => {
                if (this.record === rec) {
                    this.log.info(`program "${rec.program}" is over`);
                    await this._end();
                }
            });
        }, ms);
    }

    _clearTimer() {
        if (this._timer) {
            this.timers.clearTimeout(this._timer);
            this._timer = null;
        }
    }

    /** The time of the program is over: bring back the values now or when the pump is connected again. */
    async _end() {
        this._clearTimer();
        this.pendingRestore = true;
        if (this.client.connected && this.client.statusValid) {
            await this._restore();
        } else {
            this.log.info('values are brought back as soon as the pump is connected');
        }
    }

    /** Bring back the stored values, one change at a time. On a lost connection it is tried again later. */
    async _restore() {
        if (this._disposed || !this.record || !this.pendingRestore) {
            return;
        }
        if (!this.client.connected || !this.client.statusValid || !this.client.status) {
            return; // _onStatus tries again
        }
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
            await this._forget();
            this.log.info(`program "${rec.program}" over, values from before are back`);
        } catch (err) {
            const e = /** @type {Error & {code?: string}} */ (err);
            if (e.name === 'ProtocolError') {
                this.log.error(
                    `stored values cannot be written (${e.message}), they are dropped: ${JSON.stringify(s)}`,
                );
                await this._forget();
            } else {
                this.log.warn(
                    `values could not be brought back yet (${e.message}), trying again when the pump is connected`,
                );
            }
        }
    }

    /** Nothing is left to bring back. */
    async _forget() {
        this.record = null;
        this.pendingRestore = false;
        this._startFailed = false;
        await this.store.save(null);
        this.emit('change', null);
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
