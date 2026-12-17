'use strict';

/*
 * Protocol tests. The vectors come from tests/test_protocol.py of aquamedic-local
 * (https://github.com/patrickk88/aquamedic-local, Copyright (c) 2026 patrickk88, MIT License),
 * captured there from real EcoDrift pumps on 05.11.2026.
 */

const assert = require('node:assert/strict');
const pr = require('./protocol');

// EcoDrift status (393 bytes): on, random wave, flow 61, freq 100, feed 10 min, slot 0 = 00:00-00:00 classic 100/95
const STATUS = Buffer.from(`02413d640a645f00${'0000000001645f00'}${'ee'.repeat(8 * 47)}00`, 'hex');
const DID = 'TestDid0000000000000AB';

/** @param {number} n */
const u16 = n => Buffer.from([n >> 8, n & 0xff]);
/** @param {number} n */
const u32 = n => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
};
/** One flag buffer with the given datapoint ids set (8 bytes, big endian). */
const flagsOf = (/** @type {number[]} */ ...ids) => {
    let v = 0n;
    for (const id of ids) {
        v |= 1n << BigInt(id);
    }
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(v);
    return b;
};

describe('protocol: framing', () => {
    it('builds and parses a packet without payload', () => {
        const p = pr.buildPacket(pr.CMD.DISCOVER);
        assert.deepEqual(p, Buffer.from('0000000303000003', 'hex'));
        assert.deepEqual(pr.parsePacket(p), { cmd: pr.CMD.DISCOVER, payload: Buffer.alloc(0) });
    });

    it('builds the login frame', () => {
        const login = pr.frameLogin('abcdefghij');
        assert.deepEqual(login, Buffer.concat([Buffer.from('000000030f000008000a', 'hex'), Buffer.from('abcdefghij')]));
    });

    it('uses a varint length for long packets', () => {
        const big = pr.buildPacket(pr.CMD.P0_SEND, Buffer.alloc(400));
        assert.deepEqual([...big.subarray(4, 6)], [0x80 | (403 & 0x7f), 403 >> 7]);
        assert.deepEqual(pr.parsePacket(big), { cmd: pr.CMD.P0_SEND, payload: Buffer.alloc(400) });
    });

    it('reassembles a split stream with garbage in front', () => {
        const big = pr.buildPacket(pr.CMD.P0_SEND, Buffer.alloc(400));
        const p = pr.buildPacket(pr.CMD.DISCOVER);
        const buf = new pr.PacketBuffer();
        assert.deepEqual(buf.feed(Buffer.concat([Buffer.from([1, 2]), big.subarray(0, 100)])), []);
        assert.deepEqual(buf.feed(Buffer.concat([big.subarray(100), p])), [
            { cmd: pr.CMD.P0_SEND, payload: Buffer.alloc(400) },
            { cmd: pr.CMD.DISCOVER, payload: Buffer.alloc(0) },
        ]);
    });

    it('takes a stream byte by byte', () => {
        const frames = [pr.framePing(), pr.frameRead(7), pr.frameLogin('x')];
        const all = Buffer.concat(frames);
        const buf = new pr.PacketBuffer();
        const got = [];
        for (const b of all) {
            got.push(...buf.feed(Buffer.from([b])));
        }
        assert.deepEqual(
            got.map(g => g.cmd),
            [pr.CMD.PING, pr.CMD.P0_SEND, pr.CMD.LOGIN_REQ],
        );
    });

    it('refuses an incomplete packet and a wrong header', () => {
        assert.throws(() => pr.parsePacket(pr.framePing().subarray(0, 6)), pr.ProtocolError);
        assert.throws(() => pr.parsePacket(Buffer.from('0000000403000003', 'hex')), pr.ProtocolError);
    });

    it('builds read and write frames with sequence numbers', () => {
        const { cmd, payload } = pr.parsePacket(pr.frameRead(0x01020304));
        assert.equal(cmd, pr.CMD.P0_SEND);
        assert.deepEqual(payload, Buffer.from('0102030402', 'hex'));
    });
});

describe('protocol: replies', () => {
    it('reads the passcode', () => {
        assert.equal(
            pr.parsePasscode(Buffer.concat([Buffer.from('000a', 'hex'), Buffer.from('0123456789')])),
            '0123456789',
        );
        assert.equal(pr.parsePasscode(Buffer.from('0000', 'hex')), '');
        assert.equal(pr.parsePasscode(Buffer.alloc(0)), '');
    });

    it('reads the login answer', () => {
        assert.equal(pr.loginOk(Buffer.from([0])), true);
        assert.equal(pr.loginOk(Buffer.from([1])), false);
        assert.equal(pr.loginOk(Buffer.alloc(0)), false);
    });

    it('reads a discovery answer', () => {
        const disc = Buffer.concat([
            u16(22),
            Buffer.from(DID),
            u16(6),
            Buffer.from('020000000001', 'hex'),
            u16(8),
            Buffer.from('04020B25'),
            u16(32),
            Buffer.from(pr.PRODUCT_KEY),
            Buffer.from([0, 0]),
        ]);
        assert.deepEqual(pr.parseDiscovery(disc), {
            did: DID,
            mac: '02:00:00:00:00:01',
            firmware: '04020B25',
            productKey: pr.PRODUCT_KEY,
        });
        assert.equal(pr.parseDiscovery(Buffer.concat([u16(2), Buffer.from('ab')])), null);
    });

    it('reads the module info', () => {
        const info = pr.parseInfo(
            Buffer.concat([
                Buffer.from('00ESP82604020B25030000010303000000000002'),
                Buffer.alloc(11),
                Buffer.from(' '),
                Buffer.from(pr.PRODUCT_KEY),
            ]),
        );
        assert.deepEqual(info, { module: '00ESP826', firmware: '04020B25', productKey: pr.PRODUCT_KEY });
    });

    it('finds the status in a read reply (0x0094) and a report (0x0091)', () => {
        const reply = Buffer.concat([u32(1), Buffer.from([pr.ACTION.READ_REPLY]), STATUS]);
        assert.deepEqual(pr.statusFromP0(pr.CMD.P0_REPLY, reply, 393), STATUS);
        const report = Buffer.concat([Buffer.from([pr.ACTION.REPORT]), STATUS]);
        assert.deepEqual(pr.statusFromP0(pr.CMD.P0_REPORT, report, 393), STATUS);
        assert.equal(pr.statusFromP0(pr.CMD.PONG, Buffer.alloc(0), 393), null);
    });

    it('finds the status in the change push of the module (0x0093, sn 0, LV did, report)', () => {
        const push = Buffer.concat([u32(0), u16(22), Buffer.from(DID), Buffer.from([pr.ACTION.REPORT]), STATUS]);
        assert.deepEqual(pr.statusFromP0(pr.CMD.P0_SEND, push, 393), STATUS);
        assert.equal(pr.statusFromP0(pr.CMD.P0_SEND, Buffer.from('00000002', 'hex'), 393), null); // plain ack
        assert.equal(pr.statusFromP0(pr.CMD.P0_REPLY, Buffer.from('00000002', 'hex'), 393), null); // plain ack
    });

    it('accepts only the exact status length and reports a deviating one', () => {
        const short = Buffer.concat([Buffer.from([pr.ACTION.REPORT]), STATUS.subarray(0, -1)]);
        assert.equal(pr.statusFromP0(pr.CMD.P0_REPORT, short, pr.STATUS_LENGTH), null);
        assert.deepEqual(pr.mismatchedStatus(pr.CMD.P0_REPORT, short), STATUS.subarray(0, -1));
        const long = Buffer.concat([u32(5), Buffer.from([pr.ACTION.READ_REPLY]), STATUS, Buffer.from([0])]);
        assert.equal(pr.mismatchedStatus(pr.CMD.P0_REPLY, long)?.length, 394);
        // a correct status or a plain acknowledgement is no mismatch
        assert.equal(pr.mismatchedStatus(pr.CMD.P0_REPORT, Buffer.concat([Buffer.from([4]), STATUS])), null);
        assert.equal(pr.mismatchedStatus(pr.CMD.P0_REPLY, u32(9)), null);
    });
});

describe('protocol: SmartDrift / EcoDrift status', () => {
    it('has the schema sizes of the product', () => {
        assert.equal(pr.SCHEMA.length, 393);
        assert.equal(pr.STATUS_LENGTH, 393);
        assert.equal(pr.SCHEMA.writeLength, 392);
        assert.equal(pr.SCHEMA.flagBytes, 8);
    });

    it('decodes the raw datapoints', () => {
        const raw = pr.SCHEMA.decode(STATUS);
        assert.equal(raw.SwitchON, true);
        assert.equal(raw.PulseTide, false);
        assert.equal(raw.Mode, 2);
        assert.equal(raw.Linkage, 0);
        assert.equal(raw.AutoMode, 1);
        assert.equal(raw.Flow, 61);
    });

    it('decodes the friendly values', () => {
        const d = pr.decodeStatus(STATUS);
        assert.equal(d.power, true);
        assert.equal(pr.WAVE_MODES[d.mode], 'random');
        assert.equal(pr.WAVE_FORMS[d.waveForm], 'pulse');
        assert.equal(d.feed, false);
        assert.equal(d.timer, false);
        assert.equal(pr.LINKAGE[d.linkage], 'independent');
        assert.equal(pr.AUTO_MODES[d.autoMode], 'classic');
        assert.equal(d.flow, 61);
        assert.equal(d.frequency, 100);
        assert.equal(d.feedTime, 10);
        assert.equal(d.autoFlow, 100);
        assert.equal(d.autoFrequency, 95);
        assert.equal(d.autoFeedTime, 0);
        assert.deepEqual(d.schedule, [
            { slot: 0, start: '00:00', end: '24:00', mode: 'classic', flow: 100, frequency: 95, waveForm: 'pulse' },
        ]);
        assert.equal(d.faultActive, false);
        assert.deepEqual(d.faultList, []);
        assert.equal(Object.keys(d.faults).length, 7);
    });

    it('decodes the fault byte', () => {
        const faulty = Buffer.concat([STATUS.subarray(0, 392), Buffer.from([0b00010100])]);
        const d = pr.decodeStatus(faulty);
        assert.equal(d.faultActive, true);
        assert.deepEqual(d.faultList, ['overtemperature', 'lockedRotor']);
    });

    it('refuses a short status', () => {
        assert.throws(() => pr.decodeStatus(STATUS.subarray(0, 100)), pr.ProtocolError);
    });

    it('encodes a status block from raw datapoints and back', () => {
        const again = pr.SCHEMA.encode(pr.SCHEMA.decode(STATUS));
        assert.deepEqual(again, STATUS);
    });
});

describe('protocol: writes', () => {
    it('sends the current frequency along with a flow write', () => {
        const { flags, data, values } = pr.encodeValues({ flow: 62 }, STATUS);
        assert.equal(flags.length, 8);
        assert.equal(data.length, 392);
        assert.deepEqual(flags, flagsOf(8, 9));
        assert.equal(flags[6], 0x03);
        assert.equal(data[2], 62);
        assert.equal(data[3], 100);
        assert.deepEqual(data.subarray(0, 2), STATUS.subarray(0, 2));
        assert.deepEqual(data.subarray(3), STATUS.subarray(3, 392));
        assert.deepEqual(values, { flow: 62, frequency: 100 });
    });

    it('writes the frequency alone', () => {
        const { flags, data } = pr.encodeValues({ frequency: 99 }, STATUS);
        assert.deepEqual(flags, flagsOf(9));
        assert.equal(data[3], 99);
        assert.equal(data[2], 61);
    });

    it('refuses a flow write without status', () => {
        assert.throws(() => pr.encodeValues({ flow: 62 }), pr.ProtocolError);
    });

    it('changes bit fields without touching their neighbours', () => {
        const { flags, data } = pr.encodeValues({ mode: 'constant', power: false }, STATUS);
        assert.deepEqual(flags, flagsOf(5, 0));
        const word = data.readUInt16BE(0);
        assert.equal(word & 1, 0);
        assert.equal((word >> 5) & 3, 3);
        assert.equal((word >> 9) & 7, 1); // AutoMode untouched
    });

    it('accepts enumerations as name, number or numeric string', () => {
        for (const v of ['constant', 3, '3']) {
            assert.equal(pr.encodeValues({ mode: v }, STATUS).values.mode, 3);
        }
        assert.equal(pr.encodeValues({ waveForm: 'crossflow' }, STATUS).values.waveForm, 1);
        assert.equal(pr.encodeValues({ linkage: 2 }, STATUS).values.linkage, 2);
    });

    it('writes from zeros without a base status', () => {
        const { flags, data } = pr.encodeValues({ feed: true, feedTime: 5 });
        assert.deepEqual(data.subarray(0, 2), Buffer.from([0x00, 0x04]));
        assert.equal(data[4], 5);
        assert.deepEqual(flags, flagsOf(2, 10));
    });

    it('raises flow and frequency below the minimum of the pump', () => {
        assert.deepEqual(pr.normalizeValues({ flow: 29, frequency: 4 }), { flow: 30, frequency: 5 });
        assert.deepEqual(pr.normalizeValues({ flow: 30, frequency: 5 }), { flow: 30, frequency: 5 });
        assert.deepEqual(pr.normalizeValues({ feedTime: 1 }), { feedTime: 1 });
    });

    it('refuses values out of range and unknown keys', () => {
        for (const bad of [
            { flow: 101 },
            { flow: -1 },
            { flow: 'abc' },
            { feedTime: 0 },
            { feedTime: 61 },
            { mode: 'wild' },
            { mode: 4 },
            { nope: 1 },
            { faultActive: true },
        ]) {
            assert.throws(() => pr.encodeValues(bad, STATUS), pr.ProtocolError, JSON.stringify(bad));
        }
    });

    it('replaces the schedule and writes only the places that change', () => {
        const { flags, data, values } = pr.encodeValues(
            {
                schedule: [
                    { start: '12:00', end: '12:15', mode: 'feed', feedTime: 10 },
                    { start: '8:00', end: '12:00', mode: 'sine', flow: 60, frequency: 40, waveForm: 'crossflow' },
                    { start: '22:00', end: '23:59', mode: 'off' },
                ],
            },
            STATUS,
        );
        assert.deepEqual(flags, flagsOf(14, 15, 16));
        assert.deepEqual(data.subarray(8, 32), Buffer.from('08000c00023c28010c000c0f050a00001600173b00000000', 'hex'));
        assert.deepEqual(data.subarray(0, 8), STATUS.subarray(0, 8));
        assert.deepEqual(data.subarray(32), STATUS.subarray(32, 392));
        assert.deepEqual(values.schedule, [
            { slot: 0, start: '08:00', end: '12:00', mode: 'sine', flow: 60, frequency: 40, waveForm: 'crossflow' },
            { slot: 1, start: '12:00', end: '12:15', mode: 'feed', feedTime: 10 },
            { slot: 2, start: '22:00', end: '23:59', mode: 'off' },
        ]);
        // the pump reports exactly what was written
        const after = Buffer.concat([data, STATUS.subarray(392)]);
        assert.deepEqual(pr.decodeStatus(after).schedule, values.schedule);
    });

    it('empties unused places with 0xEE and writes nothing when the schedule is the same', () => {
        const empty = pr.encodeValues({ schedule: [] }, STATUS);
        assert.deepEqual(empty.flags, flagsOf(14));
        assert.deepEqual(empty.data.subarray(8, 16), Buffer.alloc(8, 0xee));
        const same = pr.encodeValues({ schedule: pr.decodeStatus(STATUS).schedule }, STATUS);
        assert.deepEqual(same.flags, Buffer.alloc(8));
    });

    it('takes a schedule as JSON text, with defaults and the limits of the pump', () => {
        const text = '[{"start":"00:00","end":"00:00","mode":4,"flow":10}]';
        assert.deepEqual(pr.normalizeSchedule(text), [
            { slot: 0, start: '00:00', end: '24:00', mode: 'constant', flow: 30, frequency: 100, waveForm: 'pulse' },
        ]);
        const full = Array.from({ length: 48 }, (_, i) => ({
            start: `${i >> 1}:${i % 2 ? '30' : '00'}`,
            end: `${i >> 1}:${i % 2 ? '59' : '30'}`,
            mode: 'constant',
            flow: 50,
        }));
        assert.equal(pr.normalizeSchedule(full).length, 48);
    });

    it('refuses a wrong schedule and says why', () => {
        const ok = { start: '08:00', end: '09:00', mode: 'constant', flow: 50 };
        /** @type {[unknown, RegExp][]} */
        const bad = [
            ['[{', /no valid JSON/],
            ['{}', /must be a list/],
            [null, /must be a list/],
            [[1], /entry 1 is no object/],
            [Array(49).fill(ok), /49 entries/],
            [[ok, { ...ok, start: '08:30', end: '10:00' }], /overlap: 08:00-09:00 and 08:30-10:00/],
            [[{ ...ok, start: '22:00', end: '06:00' }], /across midnight/],
            [[{ ...ok, start: '22:00', end: '24:00' }], /use 23:59/],
            [[{ ...ok, end: '08:00' }], /end must be after start/],
            [[{ ...ok, start: '8' }], /entry 1, start: "8" is no time/],
            [[{ ...ok, end: '09:60' }], /is no time/],
            [[{ ...ok, end: '25:00' }], /is no time/],
            [[{ ...ok, mode: 'wild' }], /mode: "wild" not in/],
            [[{ start: '08:00', end: '09:00', flow: 50 }], /mode/],
            [[{ ...ok, flow: undefined }], /flow: undefined outside/],
            [[{ ...ok, flow: null }], /flow: null outside/],
            [[{ ...ok, flow: 101 }], /outside 0\.\.100/],
            [[{ ...ok, waveForm: 'tide' }], /waveForm/],
            [[{ ...ok, frequenz: 5 }], /unknown frequenz/],
            [[{ start: '08:00', end: '09:00', mode: 'feed' }], /feedTime/],
        ];
        for (const [schedule, reason] of bad) {
            assert.throws(
                () => pr.encodeValues({ schedule }, STATUS),
                err => err instanceof pr.ProtocolError && reason.test(err.message),
                JSON.stringify(schedule),
            );
        }
    });

    it('frames a write with sequence number, action and flags', () => {
        const { flags, data } = pr.encodeValues({ feed: true, feedTime: 5 });
        const { cmd, payload } = pr.parsePacket(pr.frameWrite(7, flags, data));
        assert.equal(cmd, pr.CMD.P0_SEND);
        assert.deepEqual(payload.subarray(0, 5), Buffer.concat([u32(7), Buffer.from([1])]));
        assert.deepEqual(payload.subarray(5, 13), flags);
        assert.equal(payload.length, 4 + 1 + 8 + 392);
    });

    it('decodes a write back into the changed datapoints (simulator side)', () => {
        const { flags, data } = pr.encodeValues({ flow: 40, mode: 'sine' }, STATUS);
        assert.deepEqual(pr.SCHEMA.decodeWrite(flags, data), { Mode: 1, Flow: 40, Frequency: 100 });
    });
});
