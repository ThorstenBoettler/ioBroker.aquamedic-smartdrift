'use strict';

/*
 * Simulated SmartDrift pump for tests and for trying the adapter without hardware.
 *
 * Speaks the Gizwits LAN protocol of the Wi-Fi module (UDP discovery, TCP control) and imitates the
 * known behaviour of the real pump, as documented by aquamedic-local:
 * - a write whose only flag is Flow is ignored
 * - flow below the minimum (30 %) is raised to the minimum
 * - the feed pause stops the pump and ends by itself after the feed time
 * - switching the timer off keeps the schedule's flow instead of the earlier manual one
 * - changes are pushed as 0x0093: sequence 0, device id (length-prefixed), action 4, status
 */

const net = require('node:net');
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const pr = require('../lib/protocol');

/** Initial state: the captured EcoDrift status of the protocol tests (on, random, flow 61, frequency 100). */
const INITIAL_STATUS = Buffer.from(`02413d640a645f00${'0000000001645f00'}${'ee'.repeat(8 * 47)}00`, 'hex');

/**
 * @typedef {object} SimulatorOptions
 * @property {string} host address to listen on
 * @property {number} tcpPort 0 picks a free port
 * @property {number | null} udpPort null: no discovery; 0 picks a free port
 * @property {string} passcode passcode the pump hands out and expects
 * @property {boolean} bindingMode hands out its passcode on request
 * @property {string} did device id
 * @property {string} mac MAC address
 * @property {string} module module hardware version
 * @property {string} firmware module firmware version
 * @property {string} productKey Gizwits product key
 * @property {number} minFlow the pump raises lower flow values to this
 * @property {number} minuteMs length of a "minute" of the feed pause (shorter in tests)
 * @property {number | null} statusLength send a status of this length instead of 393 bytes (tests)
 * @property {number | null} staleMs after a write report the old status once more, this long after the new one (tests)
 */

/** @type {Readonly<SimulatorOptions>} */
const DEFAULTS = Object.freeze({
    host: '0.0.0.0',
    tcpPort: pr.TCP_PORT,
    udpPort: pr.UDP_PORT,
    passcode: 'SIMULATOR1',
    bindingMode: true, // hands out its passcode on request
    did: 'SimDid00000000000000SD',
    mac: '02:53:44:00:00:71',
    module: '00ESP826',
    firmware: '04020B25',
    productKey: pr.PRODUCT_KEY,
    minFlow: 30,
    minuteMs: 60000,
    statusLength: null,
    staleMs: null,
});

/** @typedef {import('../lib/client').Logger} Logger */

/** @type {Logger} */
const NO_LOG = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** @param {number} n */
function u16(n) {
    return Buffer.from([(n >> 8) & 0xff, n & 0xff]);
}

/** @param {Buffer} b */
function lv(b) {
    return Buffer.concat([u16(b.length), b]);
}

class PumpSimulator extends EventEmitter {
    /**
     * @param {Partial<SimulatorOptions> & {log?: Logger}} [options] settings, see SimulatorOptions
     */
    constructor(options = {}) {
        super();
        const { log, ...rest } = options;
        /** @type {SimulatorOptions} */
        this.opts = { ...DEFAULTS, ...rest };
        this.log = log || NO_LOG;
        /** @type {Record<string, number | boolean | Buffer>} raw datapoints */
        this.raw = pr.SCHEMA.decode(INITIAL_STATUS);
        this.bindingMode = this.opts.bindingMode;
        /** answers nothing while frozen (to test the ping watchdog) */
        this.frozen = false;
        /** @type {{flags: string, changes: Record<string, unknown>, applied: boolean}[]} writes received, newest last */
        this.writes = [];
        /** @type {Set<net.Socket>} */
        this.sockets = new Set();
        /** @type {Set<net.Socket>} */
        this.loggedIn = new Set();
        /** @type {net.Server | null} */
        this.server = null;
        /** @type {dgram.Socket | null} */
        this.udp = null;
        /** @type {NodeJS.Timeout | null} */
        this._feedTimer = null;
    }

    /**
     * Start listening.
     *
     * @returns {Promise<{tcpPort: number, udpPort: number | null}>} the ports in use (0 in the options picks a free one)
     */
    async start() {
        this.server = net.createServer(socket => this._accept(socket));
        const server = this.server;
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(this.opts.tcpPort, this.opts.host, () => {
                server.removeListener('error', reject);
                resolve(undefined);
            });
        });
        const tcpPort = /** @type {net.AddressInfo} */ (server.address()).port;
        let udpPort = null;
        const wantedUdp = this.opts.udpPort;
        if (wantedUdp !== null) {
            const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
            this.udp = udp;
            udp.on('message', (msg, rinfo) => this._discovery(msg, rinfo));
            udp.on('error', err => this.log.warn(`simulator UDP: ${err.message}`));
            await new Promise((resolve, reject) => {
                udp.once('error', reject);
                udp.bind(wantedUdp, this.opts.host, () => {
                    udp.removeListener('error', reject);
                    resolve(undefined);
                });
            });
            udpPort = udp.address().port;
        }
        this.log.info(`simulator: TCP ${tcpPort}${udpPort ? `, UDP ${udpPort}` : ''}, passcode ${this.opts.passcode}`);
        return { tcpPort, udpPort };
    }

    /** Stop listening and drop every client. */
    async stop() {
        this._stopFeed();
        this.dropConnections();
        if (this.udp) {
            this.udp.close();
            this.udp = null;
        }
        if (this.server) {
            const server = this.server;
            this.server = null;
            await new Promise(resolve => server.close(() => resolve(undefined)));
        }
    }

    /** Cut every TCP connection (like a Wi-Fi drop). */
    dropConnections() {
        for (const s of this.sockets) {
            s.destroy();
        }
        this.sockets.clear();
        this.loggedIn.clear();
    }

    /** @param {boolean} on answer nothing at all (connections stay open) */
    freeze(on) {
        this.frozen = on;
    }

    /** @param {boolean} on hand out the passcode on request (after power-up or Wi-Fi button) */
    setBindingMode(on) {
        this.bindingMode = on;
    }

    /** Current status block as the pump would send it. */
    statusBlock() {
        const full = pr.SCHEMA.encode(this.raw);
        const n = this.opts.statusLength;
        if (n === null || n === full.length) {
            return full;
        }
        return n < full.length ? full.subarray(0, n) : Buffer.concat([full, Buffer.alloc(n - full.length)]);
    }

    /** Current status, decoded. */
    get status() {
        return pr.decodeStatus(pr.SCHEMA.encode(this.raw));
    }

    /**
     * Change values as if done on the pump or in the app, then push the status.
     *
     * @param {Record<string, number | boolean | Buffer>} raw datapoints, e.g. {Flow: 50, Mode: 3}
     */
    set(raw) {
        for (const [name, value] of Object.entries(raw)) {
            if (!(name in pr.SCHEMA.byName)) {
                throw new Error(`unknown datapoint ${name}`);
            }
            this.raw[name] = value;
        }
        this._push();
    }

    /**
     * @param {string} key fault key as in decodeStatus().faults, e.g. 'overtemperature'
     * @param {boolean} on
     */
    setFault(key, on) {
        const name = Object.keys(pr.FAULT_KEYS).find(
            n => /** @type {Record<string, string>} */ (pr.FAULT_KEYS)[n] === key,
        );
        if (!name) {
            throw new Error(`unknown fault ${key}`);
        }
        this.set({ [name]: on });
    }

    // --- TCP -------------------------------------------------------------------------------

    /** @param {net.Socket} socket */
    _accept(socket) {
        this.sockets.add(socket);
        socket.setNoDelay(true);
        const buf = new pr.PacketBuffer();
        const peer = `${socket.remoteAddress}:${socket.remotePort}`;
        this.log.debug(`simulator: connection from ${peer}`);
        socket.on('data', data => {
            if (this.frozen) {
                return;
            }
            let packets;
            try {
                packets = buf.feed(data);
            } catch (err) {
                this.log.warn(`simulator: ${/** @type {Error} */ (err).message} from ${peer}`);
                socket.destroy();
                return;
            }
            for (const { cmd, payload } of packets) {
                this._answer(socket, cmd, payload);
            }
        });
        socket.on('error', () => {});
        socket.on('close', () => {
            this.sockets.delete(socket);
            this.loggedIn.delete(socket);
        });
    }

    /**
     * @param {net.Socket} socket
     * @param {Buffer} packet
     */
    _send(socket, packet) {
        if (!socket.destroyed) {
            socket.write(packet);
        }
    }

    /**
     * @param {net.Socket} socket
     * @param {number} cmd
     * @param {Buffer} payload
     */
    _answer(socket, cmd, payload) {
        const C = pr.CMD;
        switch (cmd) {
            case C.PASSCODE_REQ: {
                const pc = this.bindingMode ? Buffer.from(this.opts.passcode, 'latin1') : Buffer.alloc(0);
                this._send(socket, pr.buildPacket(C.PASSCODE_RESP, lv(pc)));
                return;
            }
            case C.LOGIN_REQ: {
                const ok = payload.equals(lv(Buffer.from(this.opts.passcode, 'latin1')));
                if (ok) {
                    this.loggedIn.add(socket);
                }
                this.log.debug(`simulator: login ${ok ? 'ok' : 'refused'}`);
                this._send(socket, pr.buildPacket(C.LOGIN_RESP, Buffer.from([ok ? 0 : 1])));
                return;
            }
            case C.PING:
                this._send(socket, pr.buildPacket(C.PONG));
                return;
            default:
        }
        if (!this.loggedIn.has(socket)) {
            this.log.debug(`simulator: command 0x${cmd.toString(16)} before login ignored`);
            return;
        }
        if (cmd === C.INFO_REQ) {
            const text = `${this.opts.module.padEnd(8).slice(0, 8)}${this.opts.firmware.padEnd(8).slice(0, 8)}030000010303000000000002`;
            this._send(
                socket,
                pr.buildPacket(
                    C.INFO_RESP,
                    Buffer.concat([
                        Buffer.from(text, 'latin1'),
                        Buffer.alloc(11),
                        Buffer.from(` ${this.opts.productKey}`),
                    ]),
                ),
            );
        } else if (cmd === C.P0_SEND && payload.length >= 5) {
            const sn = payload.subarray(0, 4);
            const action = payload[4];
            if (action === pr.ACTION.READ) {
                this._send(
                    socket,
                    pr.buildPacket(
                        C.P0_REPLY,
                        Buffer.concat([sn, Buffer.from([pr.ACTION.READ_REPLY]), this.statusBlock()]),
                    ),
                );
            } else if (action === pr.ACTION.WRITE) {
                this._send(socket, pr.buildPacket(C.P0_REPLY, sn)); // acknowledgement first
                this._write(payload.subarray(5));
            }
        } else {
            this.log.debug(`simulator: command 0x${cmd.toString(16)} ignored`);
        }
    }

    /** @param {Buffer} body flags + data */
    _write(body) {
        const n = pr.SCHEMA.flagBytes;
        const flags = body.subarray(0, n);
        let changes;
        try {
            changes = pr.SCHEMA.decodeWrite(flags, body.subarray(n));
        } catch (err) {
            this.log.warn(`simulator: write not understood: ${/** @type {Error} */ (err).message}`);
            return;
        }
        const names = Object.keys(changes);
        const entry = { flags: flags.toString('hex'), changes, applied: false };
        this.writes.push(entry);
        if (names.length === 1 && names[0] === 'Flow') {
            this.log.info('simulator: write with Flow only - ignored, like the real pump');
            this.emit('write', entry);
            return;
        }
        const before = this.statusBlock();
        const timerWas = Boolean(this.raw.TimerON);
        for (const [name, value] of Object.entries(changes)) {
            this.raw[name] = value;
        }
        if (typeof this.raw.Flow === 'number' && this.raw.Flow < this.opts.minFlow) {
            this.raw.Flow = this.opts.minFlow;
        }
        if (timerWas && 'TimerON' in changes && !changes.TimerON) {
            // the pump keeps the schedule's values, the earlier manual setting is not restored
            this.raw.Flow = Math.max(Number(this.raw.AutoFlow), this.opts.minFlow);
            this.raw.Frequency = this.raw.AutoFreq;
        }
        if ('FeedSwitch' in changes) {
            changes.FeedSwitch ? this._startFeed() : this._stopFeed();
        }
        entry.applied = true;
        this.log.info(
            `simulator: write ${JSON.stringify(changes, (k, v) => (v && v.type === 'Buffer' ? '<slot>' : v))}`,
        );
        this.emit('write', entry);
        this._push();
        if (this.opts.staleMs !== null) {
            // seen on a SmartDrift 7.1: new status, the old one once more, then the new one again
            const ms = this.opts.staleMs;
            setTimeout(() => this._push(before), ms);
            setTimeout(() => this._push(), 2 * ms);
        }
    }

    _startFeed() {
        this._stopFeed();
        const minutes = Number(this.raw.FeedTime) || 1;
        this._feedTimer = setTimeout(() => {
            this._feedTimer = null;
            this.raw.FeedSwitch = false;
            this.log.info('simulator: feed pause over');
            this._push();
        }, minutes * this.opts.minuteMs);
    }

    _stopFeed() {
        if (this._feedTimer) {
            clearTimeout(this._feedTimer);
            this._feedTimer = null;
        }
    }

    /**
     * Push the status to every logged-in client, as the module does after a change.
     *
     * @param {Buffer} [block] status block to send, the current one by default
     */
    _push(block = this.statusBlock()) {
        const did = Buffer.from(this.opts.did, 'latin1');
        const packet = pr.buildPacket(
            pr.CMD.P0_SEND,
            Buffer.concat([Buffer.alloc(4), lv(did), Buffer.from([pr.ACTION.REPORT]), block]),
        );
        for (const s of this.loggedIn) {
            if (!this.frozen) {
                this._send(s, packet);
            }
        }
        this.emit('status', this.status);
    }

    // --- UDP -------------------------------------------------------------------------------

    /**
     * @param {Buffer} msg
     * @param {dgram.RemoteInfo} rinfo
     */
    _discovery(msg, rinfo) {
        let cmd;
        try {
            ({ cmd } = pr.parsePacket(msg));
        } catch {
            return;
        }
        if (cmd !== pr.CMD.DISCOVER || this.frozen || !this.udp) {
            return;
        }
        const mac = Buffer.from(this.opts.mac.replace(/:/g, ''), 'hex');
        const payload = Buffer.concat([
            lv(Buffer.from(this.opts.did, 'latin1')),
            lv(mac),
            lv(Buffer.from(this.opts.firmware, 'latin1')),
            lv(Buffer.from(this.opts.productKey, 'latin1')),
            Buffer.alloc(2),
        ]);
        this.udp.send(pr.buildPacket(pr.CMD.DISCOVER_REPLY, payload), rinfo.port, rinfo.address);
    }
}

module.exports = { PumpSimulator, INITIAL_STATUS, DEFAULTS };
