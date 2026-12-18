'use strict';

/*
 * Gizwits LAN protocol as spoken by the Wi-Fi module of Aqua Medic SmartDrift x.1 / EcoDrift x.3 pumps.
 *
 * Ported to JavaScript from protocol.py of aquamedic-local
 * (https://github.com/patrickk88/aquamedic-local), Copyright (c) 2026 patrickk88, MIT License.
 * The full license text is in THIRD_PARTY_NOTICES.md.
 *
 * Wire format (TCP 12416 for control, UDP 12414 for discovery):
 *     00 00 00 03 | length (varint) | flag 00 | command (2 bytes) | payload
 *
 * The status block (P0) of product 63632f4902094055ab3fd994c0d612fa is 393 bytes long; its layout
 * comes from the public datapoint schema of the product and was confirmed on EcoDrift 4.3 and 8.3
 * pumps (Wi-Fi module 04020B25). SmartDrift and EcoDrift share that product key.
 *
 * Pure Node.js, no ioBroker imports, so it can be unit tested on its own.
 */

const HEADER = Buffer.from([0x00, 0x00, 0x00, 0x03]);
const TCP_PORT = 12416;
const UDP_PORT = 12414;

const CMD = Object.freeze({
    DISCOVER: 0x0003,
    DISCOVER_REPLY: 0x0004,
    PASSCODE_REQ: 0x0006,
    PASSCODE_RESP: 0x0007,
    LOGIN_REQ: 0x0008,
    LOGIN_RESP: 0x0009,
    INFO_REQ: 0x0013,
    INFO_RESP: 0x0014,
    PING: 0x0015,
    PONG: 0x0016,
    P0_READ: 0x0090, // client -> device, P0 without sequence number (not used for the SmartDrift)
    P0_REPORT: 0x0091, // device -> client, P0 without sequence number
    P0_SEND: 0x0093, // client -> device: sequence number + action + data; device -> client: change push
    P0_REPLY: 0x0094, // device -> client, answer to 0x0093
});

const ACTION = Object.freeze({
    WRITE: 0x01,
    READ: 0x02,
    READ_REPLY: 0x03,
    REPORT: 0x04,
});

/** Gizwits product key of SmartDrift x.1 and EcoDrift x.3 ("Current_Pump"). */
const PRODUCT_KEY = '63632f4902094055ab3fd994c0d612fa';
const MODEL_NAME = 'SmartDrift / EcoDrift';
const MANUFACTURER = 'Aqua Medic';

const SLOTS = 48; // timer slots per pump
const SLOT_EMPTY = 0xee; // filler byte of an unused timer slot

/**
 * @param {number} i 0..47
 * @returns {string} datapoint name of a timer slot
 */
function slotName(i) {
    return `AutoTime${String(i).padStart(2, '0')}`;
}

/** Malformed packet or value that cannot be encoded. */
class ProtocolError extends Error {
    /**
     * @param {string} message
     * @param {string} [code] for callers that show a text of their own
     * @param {string[]} [args] details for that text
     */
    constructor(message, code, args) {
        super(message);
        this.name = 'ProtocolError';
        this.code = code;
        this.args = args;
    }
}

// --- framing -----------------------------------------------------------------------------------

/**
 * @param {number} n non-negative integer
 * @returns {Buffer}
 */
function encodeVarint(n) {
    const out = [];
    do {
        const b = n & 0x7f;
        n = Math.floor(n / 128);
        out.push(n ? b | 0x80 : b);
    } while (n);
    return Buffer.from(out);
}

/**
 * @param {number} cmd command code
 * @param {Buffer} [payload]
 * @returns {Buffer} complete packet
 */
function buildPacket(cmd, payload = Buffer.alloc(0)) {
    const body = Buffer.concat([Buffer.from([0x00, (cmd >> 8) & 0xff, cmd & 0xff]), payload]);
    return Buffer.concat([HEADER, encodeVarint(body.length), body]);
}

/**
 * Parse the packet at the start of `data`.
 *
 * @param {Buffer} data
 * @returns {{cmd: number, payload: Buffer, used: number | null}} used is null while the packet is incomplete
 */
function parsePrefix(data) {
    const empty = Buffer.alloc(0);
    if (data.length < 5) {
        return { cmd: 0, payload: empty, used: null };
    }
    if (!data.subarray(0, 4).equals(HEADER)) {
        throw new ProtocolError('unexpected header');
    }
    let length = 0;
    let shift = 0;
    let i = 4;
    for (;;) {
        if (i >= data.length) {
            return { cmd: 0, payload: empty, used: null };
        }
        const b = data[i++];
        length += (b & 0x7f) * 2 ** shift;
        shift += 7;
        if (!(b & 0x80)) {
            break;
        }
        if (shift > 28) {
            throw new ProtocolError('length too long');
        }
    }
    if (data.length < i + length) {
        return { cmd: 0, payload: empty, used: null };
    }
    if (length < 3) {
        return { cmd: 0, payload: empty, used: i + length }; // too short to carry a command: skipped
    }
    const body = data.subarray(i, i + length);
    return { cmd: body.readUInt16BE(1), payload: Buffer.from(body.subarray(3)), used: i + length };
}

/**
 * One complete packet (UDP datagram) -> command and payload.
 *
 * @param {Buffer} data
 * @returns {{cmd: number, payload: Buffer}}
 */
function parsePacket(data) {
    const { cmd, payload, used } = parsePrefix(data);
    if (used === null) {
        throw new ProtocolError('incomplete packet');
    }
    return { cmd, payload };
}

/** Reassembles packets from a TCP stream. */
class PacketBuffer {
    constructor() {
        this._buf = Buffer.alloc(0);
    }

    /**
     * @param {Buffer} data bytes as they came from the socket
     * @returns {{cmd: number, payload: Buffer}[]} the packets completed by these bytes
     */
    feed(data) {
        this._buf = this._buf.length ? Buffer.concat([this._buf, data]) : Buffer.from(data);
        const out = [];
        while (this._buf.length) {
            const n = Math.min(4, this._buf.length);
            if (!this._buf.subarray(0, n).equals(HEADER.subarray(0, n))) {
                // resync on the next header
                const idx = this._buf.indexOf(HEADER, 1);
                if (idx < 0) {
                    this._buf = Buffer.alloc(0);
                    break;
                }
                this._buf = this._buf.subarray(idx);
                continue;
            }
            const { cmd, payload, used } = parsePrefix(this._buf);
            if (used === null) {
                break;
            }
            this._buf = this._buf.subarray(used);
            if (payload.length || cmd) {
                out.push({ cmd, payload });
            }
        }
        return out;
    }
}

// --- requests ----------------------------------------------------------------------------------

/** @param {number} sn */
function u32(sn) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(sn >>> 0);
    return b;
}

/** @param {number} n */
function u16(n) {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(n);
    return b;
}

function frameDiscover() {
    return buildPacket(CMD.DISCOVER);
}

function framePasscodeRequest() {
    return buildPacket(CMD.PASSCODE_REQ);
}

/** @param {string | Buffer} passcode */
function frameLogin(passcode) {
    const pc = Buffer.isBuffer(passcode) ? passcode : Buffer.from(passcode, 'latin1');
    return buildPacket(CMD.LOGIN_REQ, Buffer.concat([u16(pc.length), pc]));
}

function frameInfoRequest() {
    return buildPacket(CMD.INFO_REQ);
}

function framePing() {
    return buildPacket(CMD.PING);
}

/** @param {number} sn sequence number */
function frameRead(sn) {
    return buildPacket(CMD.P0_SEND, Buffer.concat([u32(sn), Buffer.from([ACTION.READ])]));
}

/**
 * @param {number} sn sequence number
 * @param {Buffer} flags one bit per datapoint id, big endian
 * @param {Buffer} data data block
 */
function frameWrite(sn, flags, data) {
    return buildPacket(CMD.P0_SEND, Buffer.concat([u32(sn), Buffer.from([ACTION.WRITE]), flags, data]));
}

// --- replies -----------------------------------------------------------------------------------

/**
 * 0x0007 -> passcode, '' when the pump is not in binding mode.
 *
 * @param {Buffer} payload
 */
function parsePasscode(payload) {
    if (payload.length < 2) {
        return '';
    }
    const n = payload.readUInt16BE(0);
    return payload.subarray(2, 2 + n).toString('latin1');
}

/** @param {Buffer} payload 0x0009 */
function loginOk(payload) {
    return payload.length > 0 && payload[0] === 0x00;
}

/**
 * Length-prefixed fields (2-byte big-endian length, then the bytes).
 *
 * @param {Buffer} payload
 * @returns {Buffer[]}
 */
function lvFields(payload) {
    const out = [];
    let i = 0;
    while (i + 2 <= payload.length) {
        const n = payload.readUInt16BE(i);
        i += 2;
        out.push(payload.subarray(i, i + n));
        i += n;
    }
    return out;
}

/** @param {Buffer} b */
function isAscii(b) {
    return b.every(c => c < 0x80);
}

/**
 * 0x0004 -> {did, mac, firmware, productKey}, null when it does not look like a pump.
 *
 * @param {Buffer} payload
 */
function parseDiscovery(payload) {
    const f = lvFields(payload);
    if (f.length < 4 || f[3].length !== 32 || !isAscii(f[0]) || !isAscii(f[3])) {
        return null;
    }
    return {
        did: f[0].toString('ascii'),
        mac: [...f[1]].map(b => b.toString(16).padStart(2, '0')).join(':'),
        firmware: f[2].toString('latin1'),
        productKey: f[3].toString('ascii'),
    };
}

/**
 * 0x0014 -> {module, firmware, productKey}. Fixed 8-byte text fields, the product key further in.
 *
 * @param {Buffer} payload
 */
function parseInfo(payload) {
    const text = (/** @type {Buffer} */ b) => b.toString('latin1').replace(/[\0 ]+$/, '');
    const hex = Buffer.from('0123456789abcdef');
    let productKey = '';
    for (let i = 0; i < Math.max(0, payload.length - 31); i++) {
        const chunk = payload.subarray(i, i + 32);
        if (chunk.every(c => hex.includes(c))) {
            productKey = chunk.toString('ascii');
            break;
        }
    }
    return { module: text(payload.subarray(0, 8)), firmware: text(payload.subarray(8, 16)), productKey };
}

/**
 * The possible readings of a P0 packet from the device: action byte and the data behind it.
 *
 * - 0x0094 carries the 4-byte sequence number before the action byte.
 * - 0x0091 may or may not, so both shapes are returned.
 * - The EcoDrift module (04020B25) pushes changes as 0x0093: sequence 0, then the device id as a
 *   length-prefixed string, then the report (action 0x04 + status).
 *
 * @param {number} cmd
 * @param {Buffer} payload
 * @returns {{action: number, data: Buffer}[]}
 */
function p0Candidates(cmd, payload) {
    if (cmd === CMD.P0_SEND) {
        if (payload.length < 6) {
            return [];
        }
        const n = payload.readUInt16BE(4);
        const body = payload.subarray(6 + n);
        return body.length ? [{ action: body[0], data: body.subarray(1) }] : [];
    }
    if (cmd !== CMD.P0_REPORT && cmd !== CMD.P0_REPLY) {
        return [];
    }
    const out = [];
    for (const off of [4, 0]) {
        const body = payload.subarray(off);
        if (body.length) {
            out.push({ action: body[0], data: body.subarray(1) });
        }
    }
    return out;
}

/** @param {number} action */
function isStatusAction(action) {
    return action === ACTION.READ_REPLY || action === ACTION.REPORT;
}

/**
 * Status block out of a P0 packet from the device, or null.
 *
 * @param {number} cmd
 * @param {Buffer} payload
 * @param {number} [length] expected length of the status block
 * @returns {Buffer | null}
 */
function statusFromP0(cmd, payload, length = STATUS_LENGTH) {
    for (const c of p0Candidates(cmd, payload)) {
        if (isStatusAction(c.action) && c.data.length === length) {
            return Buffer.from(c.data);
        }
    }
    return null;
}

/**
 * A P0 packet that carries a status action but not the expected length: the data, for the log.
 * null when the packet is no status at all (e.g. a plain write acknowledgement).
 *
 * @param {number} cmd
 * @param {Buffer} payload
 * @param {number} [length] expected length of the status block
 * @returns {Buffer | null}
 */
function mismatchedStatus(cmd, payload, length = STATUS_LENGTH) {
    if (statusFromP0(cmd, payload, length)) {
        return null;
    }
    const c = p0Candidates(cmd, payload).find(c => isStatusAction(c.action) && c.data.length > 0);
    return c ? Buffer.from(c.data) : null;
}

// --- datapoint schema --------------------------------------------------------------------------

/**
 * One datapoint: bit field (unit 'bit') or byte field (unit 'byte').
 *
 * @typedef {object} Attr
 * @property {number} id datapoint id (= flag bit of a write)
 * @property {string} name
 * @property {'bool' | 'enum' | 'uint8' | 'binary'} kind
 * @property {number} offset byte offset in the status block
 * @property {number} bit first bit (bit fields)
 * @property {number} length bits for bit fields, bytes otherwise
 * @property {'bit' | 'byte'} unit
 * @property {boolean} writable
 */

/**
 * @param {number} baseId
 * @param {[string, Attr['kind'], number, number][]} spec name, kind, bit, length
 * @param {number} offset
 * @returns {Attr[]}
 */
function bits(baseId, spec, offset) {
    return spec.map(([name, kind, bit, length], i) => ({
        id: baseId + i,
        name,
        kind,
        offset,
        bit,
        length,
        unit: 'bit',
        writable: true,
    }));
}

/**
 * @param {number} baseId
 * @param {[string, Attr['kind'], number, number][]} spec name, kind, offset, length
 * @returns {Attr[]}
 */
function bytes(baseId, spec) {
    return spec.map(([name, kind, offset, length], i) => ({
        id: baseId + i,
        name,
        kind,
        offset,
        bit: 0,
        length,
        unit: 'byte',
        writable: true,
    }));
}

/**
 * @param {number} baseId
 * @param {number} offset
 * @param {number} size
 * @returns {Attr[]}
 */
function slots(baseId, offset, size) {
    return Array.from({ length: SLOTS }, (_, i) => ({
        id: baseId + i,
        name: slotName(i),
        kind: /** @type {const} */ ('binary'),
        offset: offset + size * i,
        bit: 0,
        length: size,
        unit: /** @type {const} */ ('byte'),
        writable: true,
    }));
}

const FAULT_NAMES = [
    'Fault_Overcurrent',
    'Fault_Overvoltage',
    'Fault_OverTemp',
    'Fault_Undervoltage',
    'Fault_Lockedrotor',
    'Fault_no_liveload',
    'Fault_UART',
];

/** Datapoint name -> key used by decodeStatus() and the adapter (faults.*). */
const FAULT_KEYS = Object.freeze({
    Fault_Overcurrent: 'overcurrent',
    Fault_Overvoltage: 'overvoltage',
    Fault_OverTemp: 'overtemperature',
    Fault_Undervoltage: 'undervoltage',
    Fault_Lockedrotor: 'lockedRotor',
    Fault_no_liveload: 'dryRun',
    Fault_UART: 'moduleLink',
});

/**
 * @param {number} baseId
 * @param {number} offset
 * @returns {Attr[]}
 */
function faults(baseId, offset) {
    return FAULT_NAMES.map((name, i) => ({
        id: baseId + i,
        name,
        kind: /** @type {const} */ ('bool'),
        offset,
        bit: i,
        length: 1,
        unit: /** @type {const} */ ('bit'),
        writable: false,
    }));
}

/** SmartDrift x.1 / EcoDrift x.3 ("Current_Pump", packet version 4): 393 bytes status. */
const SMARTDRIFT_ATTRS = [
    ...bits(
        0,
        [
            ['SwitchON', 'bool', 0, 1],
            ['PulseTide', 'bool', 1, 1],
            ['FeedSwitch', 'bool', 2, 1],
            ['TimerON', 'bool', 3, 1],
            ['AutoPulseTide', 'bool', 4, 1],
            ['Mode', 'enum', 5, 2],
            ['Linkage', 'enum', 7, 2],
            ['AutoMode', 'enum', 9, 3],
        ],
        0,
    ),
    ...bytes(8, [
        ['Flow', 'uint8', 2, 1],
        ['Frequency', 'uint8', 3, 1],
        ['FeedTime', 'uint8', 4, 1],
        ['AutoFlow', 'uint8', 5, 1],
        ['AutoFreq', 'uint8', 6, 1],
        ['AutoFeedTime', 'uint8', 7, 1],
    ]),
    ...slots(14, 8, 8),
    ...faults(62, 392),
];

/** Encoder/decoder for one product's status block. */
class Schema {
    /**
     * @param {string} productKey
     * @param {Attr[]} attrs
     */
    constructor(productKey, attrs) {
        this.productKey = productKey;
        this.attrs = attrs;
        /** @type {Record<string, Attr>} */
        this.byName = Object.fromEntries(attrs.map(a => [a.name, a]));
        // bit fields sharing an offset form one big-endian word, bit 0 = least significant
        /** @type {Map<number, number>} */
        this.groups = new Map();
        for (const a of attrs) {
            if (a.unit === 'bit') {
                this.groups.set(a.offset, Math.max(this.groups.get(a.offset) || 0, Schema.byteLen(a)));
            }
        }
        this.length = Math.max(...attrs.map(a => a.offset + Schema.byteLen(a)));
        const writable = attrs.filter(a => a.writable);
        this.writeLength = Math.max(...writable.map(a => a.offset + Schema.byteLen(a)));
        this.flagBytes = (Math.max(...writable.map(a => a.id)) + 8) >> 3;
    }

    /** @param {Attr} a */
    static byteLen(a) {
        return a.unit === 'bit' ? (a.bit + a.length + 7) >> 3 : a.length;
    }

    /** @param {Attr} a */
    _size(a) {
        return a.unit === 'bit' ? /** @type {number} */ (this.groups.get(a.offset)) : a.length;
    }

    /**
     * Raw datapoints of a status block.
     *
     * @param {Buffer} data
     * @returns {Record<string, number | boolean | Buffer>}
     */
    decode(data) {
        if (data.length < this.length) {
            throw new ProtocolError(`status too short: ${data.length} < ${this.length}`);
        }
        /** @type {Record<string, number | boolean | Buffer>} */
        const out = {};
        for (const a of this.attrs) {
            if (a.unit === 'bit') {
                const word = data.readUIntBE(a.offset, this._size(a));
                const v = Math.floor(word / 2 ** a.bit) & ((1 << a.length) - 1);
                out[a.name] = a.kind === 'bool' ? Boolean(v) : v;
            } else if (a.kind === 'binary') {
                out[a.name] = Buffer.from(data.subarray(a.offset, a.offset + a.length));
            } else {
                out[a.name] = data.readUIntBE(a.offset, a.length);
            }
        }
        return out;
    }

    /**
     * Put raw values into a data block (in place).
     *
     * @param {Buffer} data
     * @param {Record<string, number | boolean | Buffer>} values
     * @param {boolean} onlyWritable refuse read-only datapoints
     * @returns {Attr[]} the datapoints that were set
     */
    _put(data, values, onlyWritable) {
        const touched = [];
        for (const [name, value] of Object.entries(values)) {
            const a = this.byName[name];
            if (!a || (onlyWritable && !a.writable)) {
                throw new ProtocolError(`${name} is not writable`);
            }
            touched.push(a);
            if (a.unit === 'bit') {
                const size = this._size(a);
                const word = data.readUIntBE(a.offset, size);
                const mask = ((1 << a.length) - 1) << a.bit;
                const next = (word & ~mask) | ((Number(value) << a.bit) & mask);
                data.writeUIntBE(next >>> 0, a.offset, size);
            } else if (a.kind === 'binary') {
                const raw = Buffer.from(/** @type {Buffer} */ (value));
                if (raw.length !== a.length) {
                    throw new ProtocolError(`${name} needs ${a.length} bytes`);
                }
                raw.copy(data, a.offset);
            } else {
                data.writeUIntBE(Number(value), a.offset, a.length);
            }
        }
        return touched;
    }

    /**
     * Flags and data block of a write that changes only `values`.
     *
     * One flag bit per datapoint id (big endian, like the app). The data block starts from `base`
     * (the last status) when given, so a firmware that ignored the flags would still see the
     * current values everywhere else, and from zeros otherwise.
     *
     * @param {Record<string, number | boolean | Buffer>} values raw datapoints
     * @param {Buffer | null} [base] last status block
     * @returns {{flags: Buffer, data: Buffer}}
     */
    encodeWrite(values, base) {
        const data = Buffer.alloc(this.writeLength);
        if (base) {
            base.copy(data, 0, 0, Math.min(base.length, this.writeLength));
        }
        const flags = Buffer.alloc(this.flagBytes);
        for (const a of this._put(data, values, true)) {
            flags[this.flagBytes - 1 - (a.id >> 3)] |= 1 << (a.id & 7);
        }
        return { flags, data };
    }

    /**
     * The datapoints a write changes (what the pump does with flags + data). Used by the simulator.
     *
     * @param {Buffer} flags
     * @param {Buffer} data
     * @returns {Record<string, number | boolean | Buffer>}
     */
    decodeWrite(flags, data) {
        if (flags.length !== this.flagBytes || data.length < this.writeLength) {
            throw new ProtocolError(`write has ${flags.length} flag bytes and ${data.length} data bytes`);
        }
        const padded = Buffer.alloc(this.length);
        data.copy(padded, 0, 0, this.writeLength);
        const all = this.decode(padded);
        /** @type {Record<string, number | boolean | Buffer>} */
        const out = {};
        for (const a of this.attrs) {
            if (a.writable && flags[this.flagBytes - 1 - (a.id >> 3)] & (1 << (a.id & 7))) {
                out[a.name] = all[a.name];
            }
        }
        return out;
    }

    /**
     * A complete status block from raw datapoints (missing ones are zero). Used by the simulator.
     *
     * @param {Record<string, number | boolean | Buffer>} values
     * @returns {Buffer}
     */
    encode(values) {
        const data = Buffer.alloc(this.length);
        this._put(data, values, false);
        return data;
    }
}

const SCHEMA = new Schema(PRODUCT_KEY, SMARTDRIFT_ATTRS);
const STATUS_LENGTH = SCHEMA.length;

// --- friendly values ---------------------------------------------------------------------------

/** Mode 0..3 */
const WAVE_MODES = Object.freeze(['classic', 'sine', 'random', 'constant']);
/** AutoMode 0..5: what the timer schedule does right now */
const AUTO_MODES = Object.freeze(['off', 'classic', 'sine', 'random', 'constant', 'feed']);
/** Linkage 0..2 */
const LINKAGE = Object.freeze(['independent', 'master', 'slave']);
/** PulseTide 0/1 (aquamedic-local calls 1 "tide") */
const WAVE_FORMS = Object.freeze(['pulse', 'crossflow']);

/**
 * @param {readonly string[]} names
 * @param {number} v
 */
function enumName(names, v) {
    return v >= 0 && v < names.length ? names[v] : v;
}

/**
 * @param {number} h hours
 * @param {number} m minutes
 */
function hhmm(h, m) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * One entry of the pump's schedule.
 *
 * @typedef {object} ScheduleSlot
 * @property {number} slot place in the pump, 0..47
 * @property {string} start HH:MM
 * @property {string} end HH:MM, 24:00 for the whole day (start 00:00)
 * @property {string | number} mode name of AUTO_MODES, a number when unknown
 * @property {number} [flow] % (wave modes)
 * @property {number} [frequency] % (wave modes)
 * @property {string | number} [waveForm] name of WAVE_FORMS (wave modes)
 * @property {number} [feedTime] min (mode "feed")
 */

/**
 * One timer slot, null when unused.
 *
 * @param {Buffer} raw 8 bytes: start h, start m, end h, end m, mode, flow (feed time for "feed"), frequency, wave form
 * @returns {Omit<ScheduleSlot, 'slot'> | null}
 */
function decodeSlot(raw) {
    if (raw.length !== 8 || raw[0] === SLOT_EMPTY) {
        return null;
    }
    const mode = enumName(AUTO_MODES, raw[4]);
    const wholeDay = !raw.subarray(0, 4).some(b => b !== 0); // the factory schedule
    const base = { start: hhmm(raw[0], raw[1]), end: wholeDay ? '24:00' : hhmm(raw[2], raw[3]), mode };
    if (mode === 'off') {
        return base;
    }
    if (mode === 'feed') {
        return { ...base, feedTime: raw[5] };
    }
    return { ...base, flow: raw[5], frequency: raw[6], waveForm: enumName(WAVE_FORMS, raw[7]) };
}

/**
 * @param {string} where for the error message
 * @param {unknown} value HH:MM
 * @returns {number} minutes since midnight
 */
function parseTime(where, value) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(typeof value === 'string' ? value.trim() : '');
    const minutes = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
    if (!m || Number(m[2]) > 59 || minutes > 24 * 60) {
        throw new ProtocolError(`${where}: ${JSON.stringify(value)} is no time like "08:30"`);
    }
    return minutes;
}

const SLOT_KEYS = ['slot', 'start', 'end', 'mode', 'flow', 'frequency', 'waveForm', 'feedTime'];

/**
 * Check a schedule and bring it into the form decodeStatus() returns: sorted by start, places from 0 on.
 *
 * Overlapping entries and entries across midnight are refused: how the pump handles them is not known.
 *
 * @param {unknown} value list of entries, also as JSON text
 * @returns {ScheduleSlot[]}
 */
function normalizeSchedule(value) {
    let list = value;
    if (typeof value === 'string') {
        try {
            list = JSON.parse(value);
        } catch (err) {
            throw new ProtocolError(`schedule is no valid JSON (${/** @type {Error} */ (err).message})`);
        }
    }
    if (!Array.isArray(list)) {
        throw new ProtocolError('schedule must be a list of entries, [] for an empty one');
    }
    if (list.length > SLOTS) {
        throw new ProtocolError(`schedule has ${list.length} entries, the pump stores ${SLOTS}`);
    }
    const entries = list.map((entry, i) => {
        const where = `schedule entry ${i + 1}`;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new ProtocolError(`${where} is no object`);
        }
        const unknown = Object.keys(entry).filter(key => !SLOT_KEYS.includes(key));
        if (unknown.length) {
            throw new ProtocolError(`${where}: unknown ${unknown.join(', ')} (known: ${SLOT_KEYS.join(', ')})`);
        }
        const from = parseTime(`${where}, start`, entry.start);
        let to = parseTime(`${where}, end`, entry.end);
        if (from === 0 && to === 0) {
            to = 24 * 60; // as the pump stores the whole day
        }
        if (to === 24 * 60 && from !== 0) {
            throw new ProtocolError(`${where}: end 24:00 works only with start 00:00, use 23:59`);
        }
        if (to <= from) {
            throw new ProtocolError(`${where}: end must be after start, split an entry across midnight into two`);
        }
        const mode = AUTO_MODES[enumIndex(`${where}, mode`, AUTO_MODES, entry.mode)];
        const base = {
            start: hhmm(Math.floor(from / 60), from % 60),
            end: hhmm(Math.floor(to / 60), to % 60),
            mode,
        };
        if (mode === 'off') {
            return { from, to, slot: base };
        }
        if (mode === 'feed') {
            return { from, to, slot: { ...base, feedTime: inRange(`${where}, feedTime`, entry.feedTime, 1, 60) } };
        }
        const flow = Math.max(MINIMUM.flow, inRange(`${where}, flow`, entry.flow, 0, 100));
        const frequency = Math.max(
            MINIMUM.frequency,
            inRange(`${where}, frequency`, entry.frequency === undefined ? 100 : entry.frequency, 0, 100),
        );
        const waveForm = WAVE_FORMS[enumIndex(`${where}, waveForm`, WAVE_FORMS, entry.waveForm ?? 'pulse')];
        return { from, to, slot: { ...base, flow, frequency, waveForm } };
    });
    entries.sort((a, b) => a.from - b.from);
    for (let i = 1; i < entries.length; i++) {
        if (entries[i].from < entries[i - 1].to) {
            const [a, b] = [entries[i - 1].slot, entries[i].slot].map(s => `${s.start}-${s.end}`);
            throw new ProtocolError(`schedule entries overlap: ${a} and ${b}`, 'OVERLAP', [a, b]);
        }
    }
    return entries.map((e, i) => ({ slot: i, ...e.slot }));
}

/**
 * The 8 bytes of one place in the pump. An unused place is filled with 0xEE, as the app does; zeros would
 * mean "off, the whole day".
 *
 * @param {ScheduleSlot | undefined} slot checked by normalizeSchedule(), undefined for an unused place
 * @returns {Buffer}
 */
function encodeSlot(slot) {
    if (!slot) {
        return Buffer.alloc(8, SLOT_EMPTY);
    }
    const end = slot.end === '24:00' ? '00:00' : slot.end;
    return Buffer.from([
        ...slot.start.split(':').map(Number),
        ...end.split(':').map(Number),
        AUTO_MODES.indexOf(String(slot.mode)),
        slot.feedTime ?? slot.flow ?? 0,
        slot.frequency ?? 0,
        slot.waveForm === undefined ? 0 : WAVE_FORMS.indexOf(String(slot.waveForm)),
    ]);
}

/**
 * @typedef {object} PumpStatus
 * @property {boolean} power
 * @property {number} waveForm 0 pulse, 1 cross-flow
 * @property {boolean} feed feed pause active
 * @property {boolean} timer pump runs its own schedule
 * @property {number} autoWaveForm wave form of the schedule
 * @property {number} mode 0 classic, 1 sine, 2 random, 3 constant
 * @property {number} linkage 0 independent, 1 master, 2 slave
 * @property {number} autoMode 0 off, 1 classic, 2 sine, 3 random, 4 constant, 5 feed
 * @property {number} flow %
 * @property {number} frequency %
 * @property {number} feedTime min
 * @property {number} autoFlow
 * @property {number} autoFrequency
 * @property {number} autoFeedTime
 * @property {ScheduleSlot[]} schedule
 * @property {Record<string, boolean>} faults
 * @property {boolean} faultActive
 * @property {string[]} faultList
 */

/**
 * Status block -> friendly values. Enumerations stay numbers (as ioBroker states), the schedule
 * uses names.
 *
 * @param {Buffer} data
 * @returns {PumpStatus}
 */
function decodeStatus(data) {
    const raw = SCHEMA.decode(data);
    /** @type {Record<string, boolean>} */
    const faultFlags = {};
    for (const [name, key] of Object.entries(FAULT_KEYS)) {
        faultFlags[key] = Boolean(raw[name]);
    }
    /** @type {ScheduleSlot[]} */
    const schedule = [];
    for (let i = 0; i < SLOTS; i++) {
        const s = decodeSlot(/** @type {Buffer} */ (raw[slotName(i)]));
        if (s) {
            schedule.push({ slot: i, ...s });
        }
    }
    const faultList = Object.keys(faultFlags).filter(k => faultFlags[k]);
    return {
        power: /** @type {boolean} */ (raw.SwitchON),
        waveForm: Number(raw.PulseTide),
        feed: /** @type {boolean} */ (raw.FeedSwitch),
        timer: /** @type {boolean} */ (raw.TimerON),
        autoWaveForm: Number(raw.AutoPulseTide),
        mode: /** @type {number} */ (raw.Mode),
        linkage: /** @type {number} */ (raw.Linkage),
        autoMode: /** @type {number} */ (raw.AutoMode),
        flow: /** @type {number} */ (raw.Flow),
        frequency: /** @type {number} */ (raw.Frequency),
        feedTime: /** @type {number} */ (raw.FeedTime),
        autoFlow: /** @type {number} */ (raw.AutoFlow),
        autoFrequency: /** @type {number} */ (raw.AutoFreq),
        autoFeedTime: /** @type {number} */ (raw.AutoFeedTime),
        schedule,
        faults: faultFlags,
        faultActive: faultList.length > 0,
        faultList,
    };
}

// --- writes (friendly name -> datapoint) -------------------------------------------------------

/**
 * Datapoint name and value spec: null = boolean, string[] = enumeration, [min, max] = number.
 *
 * @typedef {[string, null | readonly string[] | number[]]} WriteSpec
 */

/**
 * Friendly key -> WriteSpec. Every write here was confirmed on a real EcoDrift 8.3 (module 04020B25)
 * by aquamedic-local.
 *
 * @type {Record<string, WriteSpec>}
 */
const WRITE_MAP = Object.freeze({
    power: ['SwitchON', null],
    waveForm: ['PulseTide', WAVE_FORMS],
    feed: ['FeedSwitch', null],
    timer: ['TimerON', null],
    mode: ['Mode', WAVE_MODES],
    linkage: ['Linkage', LINKAGE],
    flow: ['Flow', [0, 100]],
    frequency: ['Frequency', [0, 100]],
    feedTime: ['FeedTime', [1, 60]],
});

/** Lowest values the pump can be set to (seen on a SmartDrift 7.1); lower ones are raised before they are sent. */
const MINIMUM = Object.freeze({ flow: 30, frequency: 5 });

/** Friendly keys that are writable. */
const WRITABLE_KEYS = Object.freeze(Object.keys(WRITE_MAP));

/**
 * @param {string} where for the error message
 * @param {readonly string[]} names
 * @param {unknown} value name, index or index as text
 * @returns {number} index in names
 */
function enumIndex(where, names, value) {
    const text = typeof value === 'string' && !/^\d+$/.test(value);
    const idx = text ? names.indexOf(value) : value === null ? NaN : Number(value);
    if (!Number.isInteger(idx) || idx < 0 || idx >= names.length) {
        throw new ProtocolError(`${where}: ${JSON.stringify(value)} not in ${names.join(', ')}`);
    }
    return idx;
}

/**
 * @param {string} where for the error message
 * @param {unknown} value number or number as text
 * @param {number} lo
 * @param {number} hi
 * @returns {number} whole number
 */
function inRange(where, value, lo, hi) {
    const v = value === null || value === '' ? NaN : Math.round(Number(value));
    if (!Number.isFinite(v) || v < lo || v > hi) {
        throw new ProtocolError(`${where}: ${String(value)} outside ${lo}..${hi}`);
    }
    return v;
}

/**
 * Values as they are written and compared with the status.
 *
 * @typedef {Record<string, number | boolean | ScheduleSlot[]>} WriteValues
 */

/**
 * Check friendly values and bring them into the form decodeStatus() returns
 * (booleans, enumeration indexes, whole numbers). Flow and frequency below the minimum of the pump are raised to it.
 *
 * @param {Record<string, unknown>} values e.g. {flow: 60, mode: 'random'} or {schedule: [...]}
 * @returns {WriteValues}
 */
function normalizeValues(values) {
    /** @type {WriteValues} */
    const out = {};
    for (const [key, value] of Object.entries(values)) {
        if (key === 'schedule') {
            out.schedule = normalizeSchedule(value);
            continue;
        }
        if (!Object.prototype.hasOwnProperty.call(WRITE_MAP, key)) {
            throw new ProtocolError(`${key} cannot be written`);
        }
        const spec = WRITE_MAP[key][1];
        if (spec === null) {
            out[key] = Boolean(value);
        } else if (typeof spec[0] === 'string') {
            out[key] = enumIndex(key, /** @type {readonly string[]} */ (spec), value);
        } else {
            const [lo, hi] = /** @type {[number, number]} */ (spec);
            const v = inRange(key, value, lo, hi);
            out[key] = Math.max(v, /** @type {Record<string, number>} */ (MINIMUM)[key] ?? lo);
        }
    }
    return out;
}

/**
 * Friendly values -> flags and data for frameWrite().
 *
 * The SmartDrift/EcoDrift firmware ignores a write whose only flag is Flow (tested by
 * aquamedic-local on 05.11.2026); Flow together with a second flag is applied. So a flow write
 * always carries the frequency as well, with its current value - the app sends both together.
 *
 * A schedule replaces the one in the pump; only the places that differ from the status are written. When
 * none differs, no flag is set.
 *
 * @param {Record<string, unknown>} values e.g. {flow: 60}, {mode: 'random'} or {schedule: [...]}
 * @param {Buffer | null} [base] last status block
 * @returns {{flags: Buffer, data: Buffer, values: WriteValues}} values: what is written, companion included
 */
function encodeValues(values, base) {
    const norm = normalizeValues(values);
    if ('flow' in norm && !('frequency' in norm)) {
        if (!base) {
            throw new ProtocolError('flow needs the current status (frequency is sent along)');
        }
        norm.frequency = /** @type {number} */ (SCHEMA.decode(base).Frequency);
    }
    /** @type {Record<string, number | Buffer>} */
    const raw = {};
    for (const [key, value] of Object.entries(norm)) {
        if (!Array.isArray(value)) {
            raw[WRITE_MAP[key][0]] = Number(value);
            continue;
        }
        const current = base ? SCHEMA.decode(base) : {};
        for (let i = 0; i < SLOTS; i++) {
            const bytes = encodeSlot(value[i]);
            const now = current[slotName(i)];
            if (!Buffer.isBuffer(now) || !now.equals(bytes)) {
                raw[slotName(i)] = bytes;
            }
        }
    }
    const { flags, data } = SCHEMA.encodeWrite(raw, base);
    return { flags, data, values: norm };
}

module.exports = {
    HEADER,
    TCP_PORT,
    UDP_PORT,
    CMD,
    ACTION,
    PRODUCT_KEY,
    MODEL_NAME,
    MANUFACTURER,
    SLOTS,
    SLOT_EMPTY,
    STATUS_LENGTH,
    ProtocolError,
    encodeVarint,
    buildPacket,
    parsePacket,
    PacketBuffer,
    frameDiscover,
    framePasscodeRequest,
    frameLogin,
    frameInfoRequest,
    framePing,
    frameRead,
    frameWrite,
    parsePasscode,
    loginOk,
    parseDiscovery,
    parseInfo,
    statusFromP0,
    mismatchedStatus,
    Schema,
    SCHEMA,
    FAULT_KEYS,
    WAVE_MODES,
    AUTO_MODES,
    LINKAGE,
    WAVE_FORMS,
    WRITE_MAP,
    MINIMUM,
    WRITABLE_KEYS,
    decodeStatus,
    normalizeSchedule,
    normalizeValues,
    encodeValues,
};
