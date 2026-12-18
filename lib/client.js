'use strict';

/*
 * Persistent LAN connection to one Aqua Medic SmartDrift pump.
 *
 * The pump keeps the TCP session open, answers a ping every few seconds and pushes its full status
 * whenever something changes (app, buttons, timer). Several clients may be logged in at the same
 * time, so the Aqua Medic app keeps working.
 *
 * Session flow and timing follow client.py of aquamedic-local
 * (https://github.com/patrickk88/aquamedic-local), Copyright (c) 2026 patrickk88, MIT License.
 * The full license text is in THIRD_PARTY_NOTICES.md.
 */

const net = require('node:net');
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const { isDeepStrictEqual } = require('node:util');
const pr = require('./protocol');

/** Timing in milliseconds. */
const DEFAULTS = Object.freeze({
    port: pr.TCP_PORT,
    connectTimeout: 8000, // TCP connect
    requestTimeout: 8000, // each handshake step
    pingInterval: 4000,
    pongTimeout: 20000, // nothing received for this long -> reconnect
    reconnectMin: 5000,
    reconnectMax: 60000,
    writeTimeout: 5000, // no status after a write for this long -> the write failed
    writeSettle: 1500, // status after a write differs from the request -> wait this long for a matching one
    staleHold: 1500, // status shortly after a confirmed write shows other values -> held back this long
});

/** Login, protocol or write problem. `code` tells which. */
class PumpError extends Error {
    /**
     * @param {string} message
     * @param {'NOT_CONNECTED' | 'DISCARDED' | 'NO_STATUS' | 'TIMEOUT' | 'LOGIN_REFUSED' | 'NEEDS_BINDING' | 'UNSUPPORTED' | 'CLOSED'} code
     */
    constructor(message, code) {
        super(message);
        this.name = 'PumpError';
        this.code = code;
    }
}

/**
 * @typedef {object} Logger
 * @property {(msg: string) => void} debug
 * @property {(msg: string) => void} info
 * @property {(msg: string) => void} warn
 * @property {(msg: string) => void} error
 */

/** @type {Logger} */
const NO_LOG = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/**
 * Timer functions. The adapter passes its own (`this.setTimeout()` and the others), so no timer outlives the
 * instance; the tools and the tests pass those of Node.js.
 *
 * @typedef {object} Timers
 * @property {(cb: () => void, ms: number) => unknown} setTimeout start a timer
 * @property {(handle: unknown) => void} clearTimeout stop a timer
 * @property {(cb: () => void, ms: number) => unknown} setInterval start an interval
 * @property {(handle: unknown) => void} clearInterval stop an interval
 */

/** One TCP connection: packet reassembly and request/answer matching. */
class Connection {
    /**
     * @param {net.Socket} socket
     * @param {Timers} timers for the request timeouts
     */
    constructor(socket, timers) {
        this.socket = socket;
        this.timers = timers;
        this.buf = new pr.PacketBuffer();
        /** @type {{cmd: number, resolve: (p: Buffer) => void, reject: (e: Error) => void, timer: unknown}[]} */
        this.waiters = [];
        /** @type {((p: {cmd: number, payload: Buffer}) => void) | null} */
        this.onPacket = null;
        /** @type {((err: Error) => void) | null} */
        this.onClose = null;
        this.closed = false;
        this.lastRx = Date.now();
        /** @type {Error | null} */
        this._error = null;
        socket.on('data', data => this._data(data));
        socket.on('error', err => {
            this._error = err;
        });
        socket.on('close', () => this._closed(this._error || new PumpError('connection closed by the pump', 'CLOSED')));
    }

    /**
     * @param {string} host
     * @param {number} port
     * @param {number} timeout ms
     * @param {Timers} timers for the connect timeout and the requests
     * @returns {Promise<Connection>}
     */
    static open(host, port, timeout, timers) {
        return new Promise((resolve, reject) => {
            const socket = net.createConnection({ host, port });
            const fail = (/** @type {Error} */ err) => {
                timers.clearTimeout(timer);
                socket.destroy();
                reject(err);
            };
            const timer = timers.setTimeout(
                () => fail(new PumpError(`no connection within ${timeout} ms`, 'TIMEOUT')),
                timeout,
            );
            socket.once('error', fail);
            socket.once('connect', () => {
                timers.clearTimeout(timer);
                socket.removeListener('error', fail);
                socket.setNoDelay(true);
                resolve(new Connection(socket, timers));
            });
        });
    }

    /** @param {Buffer} frame */
    send(frame) {
        if (!this.closed) {
            this.socket.write(frame);
        }
    }

    /**
     * Send a frame and wait for the answer with command `expect`.
     *
     * @param {Buffer} frame
     * @param {number} expect
     * @param {number} timeout ms
     * @returns {Promise<Buffer>} payload of the answer
     */
    request(frame, expect, timeout) {
        return new Promise((resolve, reject) => {
            if (this.closed) {
                reject(new PumpError('connection closed', 'CLOSED'));
                return;
            }
            const waiter = {
                cmd: expect,
                resolve,
                reject,
                timer: this.timers.setTimeout(() => {
                    this.waiters = this.waiters.filter(w => w !== waiter);
                    reject(
                        new PumpError(
                            `no answer 0x${expect.toString(16).padStart(4, '0')} within ${timeout} ms`,
                            'TIMEOUT',
                        ),
                    );
                }, timeout),
            };
            this.waiters.push(waiter);
            this.send(frame);
        });
    }

    /** @param {Error} err */
    destroy(err) {
        this._error = this._error || err;
        this.socket.destroy();
        this._closed(this._error);
    }

    /** @param {Buffer} data */
    _data(data) {
        this.lastRx = Date.now();
        let packets;
        try {
            packets = this.buf.feed(data);
        } catch (err) {
            this.destroy(/** @type {Error} */ (err));
            return;
        }
        for (const p of packets) {
            const idx = this.waiters.findIndex(w => w.cmd === p.cmd);
            if (idx >= 0) {
                const [w] = this.waiters.splice(idx, 1);
                this.timers.clearTimeout(w.timer);
                w.resolve(p.payload);
            } else if (this.onPacket) {
                this.onPacket(p);
            }
        }
    }

    /** @param {Error} err */
    _closed(err) {
        if (this.closed) {
            return;
        }
        this.closed = true;
        for (const w of this.waiters) {
            this.timers.clearTimeout(w.timer);
            w.reject(err);
        }
        this.waiters = [];
        if (this.onClose) {
            this.onClose(err);
        }
    }
}

/**
 * Passcode, login and module info.
 *
 * @param {Connection} conn
 * @param {string} passcode stored passcode, '' if none
 * @param {number} timeout ms per step
 * @returns {Promise<{passcode: string, offered: boolean, info: {module: string, firmware: string, productKey: string}}>}
 */
async function handshake(conn, passcode, timeout) {
    const offered = pr.parsePasscode(await conn.request(pr.framePasscodeRequest(), pr.CMD.PASSCODE_RESP, timeout));
    const pc = offered || passcode;
    if (!pc) {
        throw new PumpError(
            'the pump does not hand out its passcode and none is stored: power-cycle the pump or press its Wi-Fi button briefly',
            'NEEDS_BINDING',
        );
    }
    if (!pr.loginOk(await conn.request(pr.frameLogin(pc), pr.CMD.LOGIN_RESP, timeout))) {
        throw new PumpError('login refused (wrong passcode?)', 'LOGIN_REFUSED');
    }
    const info = pr.parseInfo(await conn.request(pr.frameInfoRequest(), pr.CMD.INFO_RESP, timeout));
    return { passcode: pc, offered: Boolean(offered), info };
}

/**
 * Keeps the session to one pump alive, decodes its status and sends writes one at a time.
 *
 * Events:
 * - `connection` (connected: boolean)
 * - `info` ({module, firmware, productKey})
 * - `passcode` (passcode: string) - the pump handed out a passcode that differs from the stored one
 * - `status` (status: PumpStatus, raw: Buffer)
 * - `statusMismatch` ({cmd, length, hex}) - a status block of unexpected length; writes are blocked
 * - `sessionError` (err: Error) - a connection attempt or session ended with this error
 */
class PumpClient extends EventEmitter {
    /**
     * @param {object} options
     * @param {string} options.host
     * @param {Timers} options.timers e.g. the adapter's timer functions
     * @param {string} [options.passcode] stored passcode
     * @param {Logger} [options.log] e.g. the adapter's log
     * @param {number} [options.port]
     * @param {number} [options.connectTimeout]
     * @param {number} [options.requestTimeout]
     * @param {number} [options.pingInterval]
     * @param {number} [options.pongTimeout]
     * @param {number} [options.reconnectMin]
     * @param {number} [options.reconnectMax]
     * @param {number} [options.writeTimeout]
     * @param {number} [options.writeSettle]
     * @param {number} [options.staleHold]
     */
    constructor(options) {
        super();
        if (!options || !options.host) {
            throw new Error('host is required');
        }
        if (!options.timers) {
            throw new Error('timers are required');
        }
        const { host, timers, passcode, log, ...timing } = options;
        this.host = host;
        this.timers = timers;
        this.passcode = passcode || '';
        this.log = log || NO_LOG;
        this.opts = { ...DEFAULTS, ...timing };
        this.connected = false;
        /** @type {{module: string, firmware: string, productKey: string} | null} */
        this.info = null;
        this.productSupported = false;
        /** @type {import('./protocol').PumpStatus | null} last decoded status */
        this.status = null;
        /** @type {Buffer | null} last status block, base of every write */
        this.rawStatus = null;
        /** the last status block of this session had the expected length */
        this.statusValid = false;

        /** @type {Connection | null} */
        this._conn = null;
        this._stopped = true;
        /** @type {unknown} */
        this._reconnectTimer = null;
        /** @type {unknown} */
        this._pingTimer = null;
        this._delay = this.opts.reconnectMin;
        this._sn = 0;
        this._lastFailure = '';
        /** @type {Set<number>} */
        this._mismatchLogged = new Set();
        /** @type {{values: Record<string, unknown>, resolve: (r: WriteResult) => void, reject: (e: Error) => void}[]} */
        this._queue = [];
        this._busy = false;
        /** @type {Set<(s: import('./protocol').PumpStatus) => void>} */
        this._statusWaiters = new Set();
        /** @type {((err: Error) => void) | null} */
        this._abortWrite = null;
        /** @type {{values: import('./protocol').WriteValues, until: number} | null} values confirmed just now */
        this._recent = null;
        /** @type {unknown} runs while a contradicting status is held back */
        this._heldTimer = null;
    }

    /** Connect and keep reconnecting until stop(). */
    start() {
        if (!this._stopped) {
            return;
        }
        this._stopped = false;
        this._delay = this.opts.reconnectMin;
        void this._connect();
    }

    /** Close the connection and stop reconnecting. Pending writes are discarded. */
    stop() {
        this._stopped = true;
        if (this._reconnectTimer) {
            this.timers.clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
        }
        if (this._conn) {
            this._conn.destroy(new PumpError('client stopped', 'CLOSED'));
        }
        this._discardWrites(new PumpError('client stopped, write discarded', 'DISCARDED'));
    }

    /**
     * Change values on the pump, e.g. {flow: 60}, {mode: 'random'} or {schedule: [...]} (the whole schedule).
     *
     * Writes are queued and sent one at a time: each waits for the status the pump reports
     * afterwards, as the next write is built from that status. Flow is sent together with the
     * current frequency. When the connection drops, queued writes are discarded (rejected), not
     * repeated later.
     *
     * @param {Record<string, unknown>} values friendly keys, see protocol.WRITE_MAP
     * @returns {Promise<WriteResult>}
     */
    write(values) {
        return new Promise((resolve, reject) => {
            if (!this.connected) {
                reject(new PumpError('pump not connected', 'NOT_CONNECTED'));
                return;
            }
            try {
                pr.normalizeValues(values); // fail early on bad input
            } catch (err) {
                reject(err);
                return;
            }
            this._queue.push({ values, resolve, reject });
            void this._runQueue();
        });
    }

    /** Number of writes waiting (the one being sent included). */
    get pendingWrites() {
        return this._queue.length + (this._abortWrite ? 1 : 0);
    }

    // --- session ---------------------------------------------------------------------------

    async _connect() {
        this._reconnectTimer = null;
        if (this._stopped) {
            return;
        }
        /** @type {Connection | null} */
        let conn = null;
        try {
            conn = await Connection.open(this.host, this.opts.port, this.opts.connectTimeout, this.timers);
            if (this._stopped) {
                conn.destroy(new PumpError('client stopped', 'CLOSED'));
                return;
            }
            const c = conn;
            this._conn = c;
            c.onClose = err => this._sessionEnded(c, err);
            const { passcode, info } = await handshake(c, this.passcode, this.opts.requestTimeout);
            if (this._stopped || c.closed) {
                return;
            }
            this._started(c, passcode, info);
        } catch (err) {
            if (conn) {
                conn.destroy(/** @type {Error} */ (err)); // -> _sessionEnded -> reconnect
            } else {
                this._failed(/** @type {Error} */ (err));
                this._scheduleReconnect();
            }
        }
    }

    /**
     * @param {Connection} conn
     * @param {string} passcode
     * @param {{module: string, firmware: string, productKey: string}} info
     */
    _started(conn, passcode, info) {
        if (passcode !== this.passcode) {
            this.log.info(
                `${this.host}: the pump handed out ${this.passcode ? 'a new' : 'its'} passcode, it is stored`,
            );
            this.passcode = passcode;
            this.emit('passcode', passcode);
        }
        this.info = info;
        this.productSupported = info.productKey === pr.PRODUCT_KEY;
        if (!this.productSupported) {
            this.log.warn(
                `${this.host}: unknown product key "${info.productKey}" (expected ${pr.PRODUCT_KEY}); values are read but nothing is written`,
            );
        }
        this.emit('info', info);
        this._delay = this.opts.reconnectMin;
        this._lastFailure = '';
        this._mismatchLogged.clear();
        conn.onPacket = p => this._handle(p);
        this._setConnected(true);
        this.log.info(`${this.host}: connected (module ${info.module}, firmware ${info.firmware})`);
        conn.send(pr.frameRead(this._nextSn()));
        this._pingTimer = this.timers.setInterval(() => {
            if (Date.now() - conn.lastRx > this.opts.pongTimeout) {
                conn.destroy(new PumpError(`no answer for ${Math.round(this.opts.pongTimeout / 1000)} s`, 'TIMEOUT'));
                return;
            }
            conn.send(pr.framePing());
        }, this.opts.pingInterval);
    }

    /**
     * @param {Connection} conn
     * @param {Error} err
     */
    _sessionEnded(conn, err) {
        if (this._conn !== conn) {
            return;
        }
        this._conn = null;
        if (this._pingTimer) {
            this.timers.clearInterval(this._pingTimer);
            this._pingTimer = null;
        }
        const wasConnected = this.connected;
        this._dropHeld();
        this._recent = null;
        this.statusValid = false;
        this._setConnected(false);
        this._discardWrites(new PumpError('connection lost, write discarded', 'DISCARDED'));
        if (this._stopped) {
            return;
        }
        if (wasConnected) {
            this.log.warn(`${this.host}: connection lost (${err.message})`);
            this.emit('sessionError', err);
            this._lastFailure = err.message;
        } else {
            this._failed(err);
        }
        this._scheduleReconnect();
    }

    /**
     * Log a failed connection attempt: the first time (or a new reason) as warning, repeats as debug.
     *
     * @param {Error} err
     */
    _failed(err) {
        if (this._stopped) {
            return;
        }
        const msg = `${this.host}: connection failed (${err.message}), retry in ${Math.round(this._delay / 1000)} s`;
        if (err.message !== this._lastFailure) {
            this.log.warn(msg);
            this._lastFailure = err.message;
        } else {
            this.log.debug(msg);
        }
        this.emit('sessionError', err);
    }

    _scheduleReconnect() {
        if (this._stopped || this._reconnectTimer) {
            return;
        }
        const delay = this._delay;
        this._delay = Math.min(this._delay * 2, this.opts.reconnectMax);
        this._reconnectTimer = this.timers.setTimeout(() => void this._connect(), delay);
    }

    /** @param {boolean} value */
    _setConnected(value) {
        if (value !== this.connected) {
            this.connected = value;
            this.emit('connection', value);
        }
    }

    _nextSn() {
        this._sn = (this._sn % 0xfffffffe) + 1;
        return this._sn;
    }

    /** @param {{cmd: number, payload: Buffer}} packet */
    _handle({ cmd, payload }) {
        if (cmd === pr.CMD.PONG) {
            return;
        }
        const status = pr.statusFromP0(cmd, payload);
        if (status) {
            this._onStatus(status, cmd);
            return;
        }
        const odd = pr.mismatchedStatus(cmd, payload);
        if (odd) {
            this._dropHeld();
            this.statusValid = false;
            const hex = odd.toString('hex');
            const msg = `${this.host}: status with ${odd.length} bytes instead of ${pr.STATUS_LENGTH} (cmd 0x${cmd.toString(16).padStart(4, '0')}), nothing is written until a regular status arrives. Raw data: ${hex}`;
            if (this._mismatchLogged.has(odd.length)) {
                this.log.debug(msg);
            } else {
                this._mismatchLogged.add(odd.length);
                this.log.warn(msg);
            }
            this.emit('statusMismatch', { cmd, length: odd.length, hex });
            return;
        }
        if (cmd === pr.CMD.P0_REPLY && payload.length === 4) {
            return; // plain acknowledgement of a write
        }
        this.log.debug(
            `${this.host}: ignored packet 0x${cmd.toString(16).padStart(4, '0')}: ${payload.subarray(0, 32).toString('hex')}`,
        );
    }

    /**
     * @param {Buffer} raw
     * @param {number} cmd
     */
    _onStatus(raw, cmd) {
        let status;
        try {
            status = pr.decodeStatus(raw);
        } catch (err) {
            this.log.warn(
                `${this.host}: status not readable (${/** @type {Error} */ (err).message}): ${raw.toString('hex')}`,
            );
            return;
        }
        this.log.debug(`${this.host}: status via 0x${cmd.toString(16).padStart(4, '0')}`);
        this._dropHeld(); // only the newest status counts
        const holdMs = this._recent ? this._recent.until - Date.now() : 0;
        const differences = this._recent && holdMs > 0 ? diff(this._recent.values, status) : [];
        if (differences.length) {
            // The pump can report the old values once more right after it confirmed a write. Taken at face
            // value the states would jump back and the next write would start from old values.
            this.log.debug(
                `${this.host}: status contradicts the write just confirmed (${differences.map(d => `${d.key}=${String(d.got)}`).join(', ')}), waiting ${holdMs} ms for a newer one`,
            );
            this._heldTimer = this.timers.setTimeout(() => {
                this._heldTimer = null;
                this._applyStatus(status, raw);
            }, holdMs);
            return;
        }
        this._applyStatus(status, raw);
    }

    /** Forget a status that is held back. */
    _dropHeld() {
        if (this._heldTimer) {
            this.timers.clearTimeout(this._heldTimer);
            this._heldTimer = null;
        }
    }

    /**
     * @param {import('./protocol').PumpStatus} status
     * @param {Buffer} raw
     */
    _applyStatus(status, raw) {
        this.rawStatus = raw;
        this.statusValid = true;
        this.status = status;
        this.emit('status', status, raw);
        for (const waiter of [...this._statusWaiters]) {
            waiter(status);
        }
    }

    // --- writes ----------------------------------------------------------------------------

    async _runQueue() {
        if (this._busy) {
            return;
        }
        this._busy = true;
        try {
            while (this._queue.length) {
                const job = /** @type {(typeof this._queue)[number]} */ (this._queue.shift());
                try {
                    job.resolve(await this._writeNow(job.values));
                } catch (err) {
                    job.reject(/** @type {Error} */ (err));
                }
            }
        } finally {
            this._busy = false;
        }
    }

    /**
     * @param {Record<string, unknown>} values
     * @returns {Promise<WriteResult>}
     */
    _writeNow(values) {
        return new Promise((resolve, reject) => {
            const conn = this._conn;
            if (!conn || !this.connected) {
                reject(new PumpError('pump not connected', 'NOT_CONNECTED'));
                return;
            }
            if (!this.productSupported) {
                reject(new PumpError(`product ${this.info?.productKey} is not supported for writing`, 'UNSUPPORTED'));
                return;
            }
            if (!this.rawStatus || !this.statusValid) {
                reject(new PumpError('no valid status of the pump yet, nothing is written', 'NO_STATUS'));
                return;
            }
            let enc;
            try {
                enc = pr.encodeValues(values, this.rawStatus);
            } catch (err) {
                reject(err);
                return;
            }
            const expected = enc.values;
            if (!enc.flags.some(b => b !== 0)) {
                // the schedule is in the pump already
                const status = /** @type {import('./protocol').PumpStatus} */ (this.status);
                resolve({ confirmed: true, values: expected, status, differences: [] });
                return;
            }
            if (this._recent) {
                // these values change again now
                const rest = Object.entries(this._recent.values).filter(([key]) => !(key in expected));
                this._recent.values = Object.fromEntries(rest);
            }
            /** @type {unknown} */
            let settle = null;
            let seen = false;
            const finish = (/** @type {() => void} */ done) => {
                this.timers.clearTimeout(timer);
                if (settle) {
                    this.timers.clearTimeout(settle);
                }
                this._statusWaiters.delete(onStatus);
                this._abortWrite = null;
                done();
            };
            const onStatus = (/** @type {import('./protocol').PumpStatus} */ status) => {
                const differences = diff(expected, status);
                if (!differences.length) {
                    const still = this._recent && this._recent.until > Date.now() ? this._recent.values : {};
                    this._recent = { values: { ...still, ...expected }, until: Date.now() + this.opts.staleHold };
                    finish(() => resolve({ confirmed: true, values: expected, status, differences }));
                } else if (!seen) {
                    seen = true;
                    settle = this.timers.setTimeout(() => {
                        const latest = /** @type {import('./protocol').PumpStatus} */ (this.status);
                        finish(() =>
                            resolve({
                                confirmed: false,
                                values: expected,
                                status: latest,
                                differences: diff(expected, latest),
                            }),
                        );
                    }, this.opts.writeSettle);
                }
            };
            const timer = this.timers.setTimeout(() => {
                if (!seen) {
                    finish(() =>
                        reject(
                            new PumpError(
                                `no status from the pump within ${this.opts.writeTimeout} ms after the write`,
                                'TIMEOUT',
                            ),
                        ),
                    );
                }
            }, this.opts.writeTimeout);
            this._statusWaiters.add(onStatus);
            this._abortWrite = err => finish(() => reject(err));
            this.log.debug(`${this.host}: write ${JSON.stringify(expected)} flags=${enc.flags.toString('hex')}`);
            conn.send(pr.frameWrite(this._nextSn(), enc.flags, enc.data));
            // ask for the full status right after, in case the pump only acknowledges
            conn.send(pr.frameRead(this._nextSn()));
        });
    }

    /** @param {Error} err */
    _discardWrites(err) {
        const queued = this._queue.splice(0);
        if (this._abortWrite) {
            this._abortWrite(err);
        }
        for (const job of queued) {
            job.reject(err);
        }
        if (queued.length) {
            this.log.info(`${this.host}: ${queued.length} queued write(s) discarded (${err.message})`);
        }
    }
}

/**
 * @typedef {object} WriteResult
 * @property {boolean} confirmed the pump reports every written value
 * @property {import('./protocol').WriteValues} values what was written (companion values included)
 * @property {import('./protocol').PumpStatus} status the status after the write
 * @property {{key: string, wanted: unknown, got: unknown}[]} differences written values the pump reports differently
 */

/**
 * @param {import('./protocol').WriteValues} expected
 * @param {import('./protocol').PumpStatus} status
 */
function diff(expected, status) {
    const out = [];
    for (const [key, wanted] of Object.entries(expected)) {
        const got = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (status))[key];
        if (!isDeepStrictEqual(got, wanted)) {
            out.push({ key, wanted, got });
        }
    }
    return out;
}

/**
 * Connect once: fetch the passcode (if the pump hands it out), log in, read module info and one status.
 * For the admin page ("test connection", "fetch passcode").
 *
 * @param {string} host
 * @param {object} options
 * @param {Timers} options.timers e.g. the adapter's timer functions
 * @param {string} [options.passcode] stored passcode
 * @param {number} [options.port]
 * @param {number} [options.timeout] ms per step
 * @returns {Promise<{passcode: string, offered: boolean, module: string, firmware: string, productKey: string, status: import('./protocol').PumpStatus | null, statusLength: number | null, raw: string | null}>}
 */
async function probe(host, options) {
    const { timers } = options;
    const port = options.port || pr.TCP_PORT;
    const timeout = options.timeout || DEFAULTS.connectTimeout;
    const conn = await Connection.open(host, port, timeout, timers);
    try {
        const { passcode, offered, info } = await handshake(conn, options.passcode || '', timeout);
        /** @type {{status: import('./protocol').PumpStatus | null, statusLength: number | null, raw: string | null}} */
        const result = await new Promise(resolve => {
            const timer = timers.setTimeout(() => resolve({ status: null, statusLength: null, raw: null }), timeout);
            conn.onPacket = ({ cmd, payload }) => {
                const status = pr.statusFromP0(cmd, payload);
                const odd = status ? null : pr.mismatchedStatus(cmd, payload);
                if (status || odd) {
                    timers.clearTimeout(timer);
                    resolve({
                        status: status ? pr.decodeStatus(status) : null,
                        statusLength: (status || /** @type {Buffer} */ (odd)).length,
                        raw: (status || /** @type {Buffer} */ (odd)).toString('hex'),
                    });
                }
            };
            conn.onClose = () => {
                timers.clearTimeout(timer);
                resolve({ status: null, statusLength: null, raw: null });
            };
            conn.send(pr.frameRead(1));
        });
        return { passcode, offered, ...info, ...result };
    } finally {
        conn.destroy(new PumpError('probe done', 'CLOSED'));
    }
}

/**
 * Search the network by UDP broadcast, as the app does.
 *
 * @param {object} options
 * @param {Timers} options.timers e.g. the adapter's timer functions
 * @param {number} [options.timeout] ms to collect answers
 * @param {string} [options.target] broadcast or unicast address
 * @param {number} [options.port] UDP port of the pumps
 * @returns {Promise<{host: string, did: string, mac: string, firmware: string, productKey: string}[]>}
 */
function discover(options) {
    const { timers } = options;
    const timeout = options.timeout ?? 3000;
    const target = options.target || '255.255.255.255';
    const port = options.port || pr.UDP_PORT;
    return new Promise((resolve, reject) => {
        const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        /** @type {Map<string, {host: string, did: string, mac: string, firmware: string, productKey: string}>} */
        const found = new Map();
        let done = false;
        const end = (/** @type {Error | null} */ err) => {
            if (done) {
                return;
            }
            done = true;
            if (timer !== undefined) {
                timers.clearTimeout(timer);
            }
            try {
                sock.close();
            } catch {
                // already closed
            }
            err ? reject(err) : resolve([...found.values()]);
        };
        /** @type {unknown} */
        let timer;
        sock.on('error', err => end(err));
        sock.on('message', (msg, rinfo) => {
            try {
                const { cmd, payload } = pr.parsePacket(msg);
                const info = cmd === pr.CMD.DISCOVER_REPLY ? pr.parseDiscovery(payload) : null;
                if (info) {
                    found.set(rinfo.address, { host: rinfo.address, ...info });
                }
            } catch {
                // not a Gizwits packet
            }
        });
        sock.bind(0, () => {
            sock.setBroadcast(true);
            sock.send(pr.frameDiscover(), port, target, err => err && end(err));
            timer = timers.setTimeout(() => end(null), timeout);
        });
    });
}

module.exports = { PumpClient, PumpError, probe, discover, DEFAULTS };
