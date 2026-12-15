import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BBConnection } from '../../core/bb-connection';
import { ServiceDispatcher } from '../../core/bb-protocol';
import { BBWriter } from '../../core/bb-writer';
import { BBReader } from '../../core/bb-reader';
import { XOnlineNatType } from '../../core/nat-compatibility';
import { DWSessionRepository } from '../../infrastructure/persistance/repositories/dw-session.repository';
import { MatchmakingHandler } from './matchmaking.handler';

class MockSocket extends EventEmitter {
  public remoteAddress: string;
  public remotePort: number;
  public destroyed = false;
  public written: Buffer[] = [];

  constructor(remoteAddress = '203.0.113.10', remotePort = 40000) {
    super();
    this.remoteAddress = remoteAddress;
    this.remotePort = remotePort;
  }

  write(buf: Buffer): boolean {
    this.written.push(Buffer.from(buf));
    return true;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

/** Build an in-memory Mongoose-compatible Model stub for DWSessionRepository. */
function makeInMemoryModel() {
  const store = new Map<string, any>();

  const execWrap = <T>(val: T) => ({
    lean: () => ({ exec: async () => val }),
    exec: async () => val,
  });

  const matchFilter = (doc: any, filter: any): boolean => {
    if (!filter) return true;
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$or' && Array.isArray(v)) {
        if (!v.some((sub) => matchFilter(doc, sub))) return false;
        continue;
      }
      if (v && typeof v === 'object' && '$in' in (v as any)) {
        if (!(v as any).$in.includes(doc[k])) return false;
        continue;
      }
      if (Array.isArray(doc[k])) {
        if (!doc[k].includes(v)) return false;
        continue;
      }
      if (doc[k] !== v) return false;
    }
    return true;
  };

  return {
    store,
    findOne: (filter: any) => {
      let found: any = null;
      for (const doc of store.values()) {
        if (matchFilter(doc, filter)) {
          found = { ...doc, members: Array.isArray(doc.members) ? [...doc.members] : [] };
          break;
        }
      }
      return execWrap(found);
    },
    find: (filter: any) => {
      const matches: any[] = [];
      for (const doc of store.values()) {
        if (matchFilter(doc, filter)) {
          matches.push({ ...doc, members: Array.isArray(doc.members) ? [...doc.members] : [] });
        }
      }
      return execWrap(matches);
    },
    findOneAndUpdate: (filter: any, update: any) => {
      const sid = filter.sessionId ?? update.sessionId;
      const prev = store.get(sid) || {};
      const next = { ...prev, ...update };
      store.set(sid, next);
      return execWrap(next);
    },
    updateOne: (filter: any, update: any) => {
      let matchedCount = 0;
      for (const [sid, doc] of store.entries()) {
        if (matchFilter(doc, filter)) {
          store.set(sid, { ...doc, ...update });
          matchedCount++;
          break;
        }
      }
      return execWrap({ matchedCount, modifiedCount: matchedCount });
    },
    deleteOne: (filter: any) => {
      let deletedCount = 0;
      for (const [sid, doc] of store.entries()) {
        if (matchFilter(doc, filter)) {
          store.delete(sid);
          deletedCount++;
          break;
        }
      }
      return execWrap({ deletedCount });
    },
    deleteMany: (filter: any) => {
      let deletedCount = 0;
      for (const [sid, doc] of Array.from(store.entries())) {
        if (matchFilter(doc, filter)) {
          store.delete(sid);
          deletedCount++;
        }
      }
      return execWrap({ deletedCount });
    },
  };
}

/** Build an LSB-first bit-packed hello frame (msg_type = 0x07) with the given XUID and gamertag. */
function buildHelloFrame(xuid: bigint, gamertag = 'Player'): Buffer {
  // Bit layout expected by BBConnection.handleHello:
  // more_data(1) | tag(5) | titleId(32) | tag(5) | seed(32) | auth_proof(128 bytes)
  const bits: number[] = [];
  const pushBits = (val: number, count: number) => {
    for (let i = 0; i < count; i++) {
      bits.push((val >>> i) & 1);
    }
  };
  pushBits(0, 1);
  pushBits(8, 5);
  pushBits(0x415608c3, 32);
  pushBits(8, 5);
  pushBits(0x12345678, 32);

  const authProof = Buffer.alloc(128);
  authProof.writeUInt16LE(0x08c3, 0x05);
  authProof.writeBigUInt64LE(xuid, 0x19);
  authProof.write(gamertag, 0x21, 'ascii');
  for (const byte of authProof) {
    pushBits(byte, 8);
  }
  while (bits.length % 8 !== 0) bits.push(0);

  const payload = Buffer.alloc(bits.length / 8);
  for (let i = 0; i < payload.length; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b |= bits[i * 8 + j] << j;
    }
    payload[i] = b;
  }

  const bodyLen = 2 + payload.length;
  const frame = Buffer.alloc(4 + bodyLen);
  frame.writeUInt32LE(bodyLen, 0);
  frame[4] = 0x00;
  frame[5] = 0x07;
  payload.copy(frame, 6);
  return frame;
}

function makeAuthedConn(
  dispatcher: ServiceDispatcher,
  xuid: bigint,
  remoteAddress: string,
  opts: { natType?: number; localIp?: string; mac?: string } = {},
) {
  const socket = new MockSocket(remoteAddress);
  const conn = new BBConnection(socket as any, dispatcher);
  (conn as any).feed(buildHelloFrame(xuid, 'Tester'));
  if (opts.natType !== undefined) conn.player.natType = opts.natType;
  if (opts.localIp !== undefined) conn.player.localIp = opts.localIp;
  if (opts.mac !== undefined) conn.player.macAddressStr = opts.mac;
  socket.written.length = 0; // clear hello reply
  return { conn, socket };
}

function buildCreateOrUpdateBody(
  op: number,
  sessionId: bigint,
  intFields: number[],
  xnkey = Buffer.alloc(16, 0xab),
): Buffer {
  const w = new BBWriter();
  w.u8(op);
  w.blob(Buffer.alloc(42));
  w.u32(0x3e8);
  w.u32(18);
  w.u64(sessionId);
  w.blob(xnkey);
  for (let i = 0; i < 8; i++) w.i32(intFields[i] ?? 0);
  return w.toBuffer();
}

function buildSearchBody(filters: number[]): Buffer {
  const w = new BBWriter();
  w.u8(5);
  w.u32(0); // mode
  w.u32(0); // skip
  w.u32(50); // maxResults
  for (const f of filters) w.i32(f);
  return w.toBuffer();
}

function buildLeaveBody(sessionId?: bigint): Buffer {
  const w = new BBWriter();
  w.u8(3);
  if (sessionId !== undefined) {
    w.u64(sessionId);
  }
  return w.toBuffer();
}

function decodeTaskReply(frame: Buffer) {
  // frame: [4 bytes len][0x00][0x01][payload]
  const payload = frame.subarray(6);
  const r = new BBReader(payload);
  const txn = r.u64();
  const error = r.u32();
  const op = r.u8();
  const count = r.u32();
  const total = r.u32();
  return { txn, error, op, count, total, reader: r };
}

describe('BO2 Demonware Matchmaking Hardening', () => {
  it('binds sessions to owning TCP connection and prevents victim eviction on attacker disconnect', async () => {
    const model = makeInMemoryModel();
    const repo = new DWSessionRepository(model as any);
    const deletedNetplayXuids: string[] = [];
    const xboxPres: any = {
      deleteSession: async (xuidHex: string) => {
        deletedNetplayXuids.push(xuidHex);
      },
      searchSessions: async () => [],
    };
    const dispatcher = new ServiceDispatcher();
    const handler = new MatchmakingHandler(xboxPres, repo);
    dispatcher.registerOnDisconnect((c) => {
      void handler.onDisconnect(c);
    });

    const victimXuid = 0x0009000000001111n;
    const sessionId = 0x800000000000aaaan;
    const sidHex = sessionId.toString(16).padStart(16, '0');
    const victimIntFields = [1000, 10, 20, 30, 40, 50, 60, 70];

    const { conn: victim } = makeAuthedConn(dispatcher, victimXuid, '203.0.113.10');
    const { conn: attacker, socket: attackerSock } = makeAuthedConn(
      dispatcher,
      victimXuid,
      '198.51.100.99',
    );

    assert.equal(victim.isXuidOwner, true);
    assert.equal(attacker.isXuidOwner, false);

    // Victim creates session
    await handler.handle(1, buildCreateOrUpdateBody(1, sessionId, victimIntFields), victim);
    const storedAfterCreate = await repo.getBySessionId(sidHex);
    assert.ok(storedAfterCreate);
    assert.equal(storedAfterCreate.ownerConnId, victim.connectionId);

    // Attacker claiming victim's XUID attempts to overwrite via createSession -> refused
    await handler.handle(
      1,
      buildCreateOrUpdateBody(1, sessionId, [999, 1, 2, 3, 4, 5, 6, 7]),
      attacker,
    );
    const attackerReply = decodeTaskReply(attackerSock.written[attackerSock.written.length - 1]);
    assert.equal(attackerReply.count, 0);

    // Attacker attempts to mutate via updateSession -> refused
    await handler.handle(
      12,
      buildCreateOrUpdateBody(12, sessionId, [999, 1, 2, 3, 4, 5, 6, 7]),
      attacker,
    );
    const stillVictim = await repo.getBySessionId(sidHex);
    assert.deepEqual(stillVictim.intFields, victimIntFields);
    assert.equal(stillVictim.ownerConnId, victim.connectionId);

    // Attacker disconnects -> victim's DW session AND netplay session must stay alive!
    await handler.onDisconnect(attacker);
    attacker.destroy();
    assert.ok(await repo.getBySessionId(sidHex));
    assert.equal(deletedNetplayXuids.length, 0);

    // Victim disconnects -> victim's DW session and netplay session ARE cleaned up!
    await handler.onDisconnect(victim);
    victim.destroy();
    assert.equal(await repo.getBySessionId(sidHex), null);
    assert.deepEqual(deletedNetplayXuids, [victimXuid.toString(16).padStart(16, '0')]);
  });

  it('enforces owner check directly in DWSessionRepository.create and update', async () => {
    const model = makeInMemoryModel();
    const repo = new DWSessionRepository(model as any);

    await repo.create({
      sessionId: '800000000000bbbb',
      xuid: '0009000000002222',
      ownerConnId: 'conn-owner-1',
      hostIp: '203.0.113.10',
      intFields: [1, 2, 3, 4, 5, 6, 7, 8],
    });

    // Non-owner create throws
    await assert.rejects(
      repo.create({
        sessionId: '800000000000bbbb',
        xuid: '0009000000002222',
        ownerConnId: 'conn-attacker-2',
        hostIp: '198.51.100.20',
      }),
      /owned by another connection/,
    );

    // Non-owner update returns false and does not mutate
    const denied = await repo.update(
      '800000000000bbbb',
      'conn-attacker-2',
      '0009000000002222',
      { intFields: [9, 9, 9, 9, 9, 9, 9, 9] },
    );
    assert.equal(denied, false);
    const unchanged = await repo.getBySessionId('800000000000bbbb');
    assert.deepEqual(unchanged.intFields, [1, 2, 3, 4, 5, 6, 7, 8]);

    // Owner update succeeds
    const allowed = await repo.update(
      '800000000000bbbb',
      'conn-owner-1',
      '0009000000002222',
      { intFields: [10, 20, 30, 40, 50, 60, 70, 80] },
    );
    assert.equal(allowed, true);
    const updated = await repo.getBySessionId('800000000000bbbb');
    assert.deepEqual(updated.intFields, [10, 20, 30, 40, 50, 60, 70, 80]);
  });

  it('preserves stored intFields[1..7] and enforces NAT compatibility with same-LAN exception', async () => {
    const model = makeInMemoryModel();
    const repo = new DWSessionRepository(model as any);
    const dispatcher = new ServiceDispatcher();

    const hostXuid = 0x0009000000003333n;
    const sid = 0x800000000000ccccn;
    const sidHex = sid.toString(16).padStart(16, '0');
    const storedIntFields = [1000, 11, 22, 33, 44, 55, 66, 77];

    await repo.create({
      sessionId: sidHex,
      xuid: hostXuid.toString(16).padStart(16, '0'),
      ownerConnId: 'conn-host-strict',
      hostIp: '203.0.113.10',
      localIp: '192.168.1.10',
      natType: XOnlineNatType.STRICT,
      intFields: storedIntFields,
      intFields2: [1, 2, 3, 4],
    });

    const xboxPres: any = {
      deleteSession: async () => {},
      searchSessions: async () => [
        {
          sessionId: sidHex,
          xuid: hostXuid.toString(16).padStart(16, '0'),
          hostAddress: '203.0.113.10',
          macAddress: '001122334455',
          port: 36000,
          flags: 0x3e8,
          publicSlotsCount: 18,
          privateSlotsCount: 0,
          natType: XOnlineNatType.STRICT,
        },
      ],
    };

    const handler = new MatchmakingHandler(xboxPres, repo);
    const searchFilters = [901, 902, 903, 904, 905, 906, 907];

    // 1. Remote STRICT searcher -> refused (0 results)
    const { conn: remoteStrict, socket: s1 } = makeAuthedConn(
      dispatcher,
      0x0009000000004441n,
      '198.51.100.20',
      { natType: XOnlineNatType.STRICT, localIp: '192.168.1.20', mac: 'aabbccddeef1' },
    );
    await handler.handle(5, buildSearchBody(searchFilters), remoteStrict);
    assert.equal(decodeTaskReply(s1.written[0]).count, 0);
    remoteStrict.destroy();

    // 2. Remote MODERATE searcher -> refused (0 results)
    const { conn: remoteMod, socket: s2 } = makeAuthedConn(
      dispatcher,
      0x0009000000004442n,
      '198.51.100.21',
      { natType: XOnlineNatType.MODERATE, localIp: '192.168.1.21', mac: 'aabbccddeef2' },
    );
    await handler.handle(5, buildSearchBody(searchFilters), remoteMod);
    assert.equal(decodeTaskReply(s2.written[0]).count, 0);
    remoteMod.destroy();

    // 3. CGNAT (same public IP, different /24 local subnet) STRICT -> refused
    const { conn: cgnatStrict, socket: s3 } = makeAuthedConn(
      dispatcher,
      0x0009000000004443n,
      '203.0.113.10',
      { natType: XOnlineNatType.STRICT, localIp: '192.168.2.25', mac: 'aabbccddeef3' },
    );
    await handler.handle(5, buildSearchBody(searchFilters), cgnatStrict);
    assert.equal(decodeTaskReply(s3.written[0]).count, 0);
    cgnatStrict.destroy();

    // 4. Same-LAN STRICT (same public IP + same /24 local subnet) -> allowed!
    const { conn: sameLanStrict, socket: s4 } = makeAuthedConn(
      dispatcher,
      0x0009000000004444n,
      '203.0.113.10',
      { natType: XOnlineNatType.STRICT, localIp: '192.168.1.25', mac: 'aabbccddeef4' },
    );
    await handler.handle(5, buildSearchBody(searchFilters), sameLanStrict);
    assert.equal(decodeTaskReply(s4.written[0]).count, 1);
    sameLanStrict.destroy();

    // 5. Remote OPEN searcher -> allowed AND stored intFields[1..7] are preserved (not overwritten!)
    const { conn: remoteOpen, socket: s5 } = makeAuthedConn(
      dispatcher,
      0x0009000000004445n,
      '198.51.100.25',
      { natType: XOnlineNatType.OPEN, mac: 'aabbccddeef5' },
    );
    await handler.handle(5, buildSearchBody(searchFilters), remoteOpen);
    const reply = decodeTaskReply(s5.written[0]);
    assert.equal(reply.count, 1);

    // Parse result fields to verify intFields[0..7]
    const r = reply.reader;
    r.blob(); // xnaddr
    r.blob(); // nonce
    r.u32();
    r.u32();
    r.u32();
    const returnedSid = r.u64();
    assert.equal(returnedSid, sid);
    r.blob(); // xnkey
    const returnedIntFields: number[] = [];
    for (let i = 0; i < 8; i++) returnedIntFields.push(r.i32());
    assert.deepEqual(returnedIntFields, storedIntFields);
    remoteOpen.destroy();

    // 6. Unknown NAT searcher -> fail-open (allowed)
    const { conn: remoteUnknown, socket: s6 } = makeAuthedConn(
      dispatcher,
      0x0009000000004446n,
      '198.51.100.26',
      { natType: XOnlineNatType.UNKNOWN, mac: 'aabbccddeef6' },
    );
    await handler.handle(5, buildSearchBody(searchFilters), remoteUnknown);
    assert.equal(decodeTaskReply(s6.written[0]).count, 1);
    remoteUnknown.destroy();
  });

  it('implements leaveSession (op=3) removing only the calling connection and cleaning up when empty', async () => {
    const model = makeInMemoryModel();
    const repo = new DWSessionRepository(model as any);
    const deletedNetplayXuids: string[] = [];
    const xboxPres: any = {
      deleteSession: async (xuidHex: string) => {
        deletedNetplayXuids.push(xuidHex);
      },
      searchSessions: async () => [],
    };
    const dispatcher = new ServiceDispatcher();
    const handler = new MatchmakingHandler(xboxPres, repo);

    const ownerXuid = 0x0009000000005551n;
    const memberXuid = 0x0009000000005552n;
    const outsiderXuid = 0x0009000000005553n;
    const sid = 0x800000000000ddddn;
    const sidHex = sid.toString(16).padStart(16, '0');

    const { conn: owner } = makeAuthedConn(dispatcher, ownerXuid, '203.0.113.10');
    const { conn: member } = makeAuthedConn(dispatcher, memberXuid, '198.51.100.10');
    const { conn: outsider } = makeAuthedConn(dispatcher, outsiderXuid, '198.51.100.99');

    await handler.handle(1, buildCreateOrUpdateBody(1, sid, [1, 2, 3, 4, 5, 6, 7, 8]), owner);
    await repo.addMember(sidHex, member.connectionId);

    // Outsider cannot remove anyone or delete the session
    await handler.handle(3, buildLeaveBody(sid), outsider);
    let doc = await repo.getBySessionId(sidHex);
    assert.deepEqual(doc.members, [owner.connectionId, member.connectionId]);
    assert.equal(deletedNetplayXuids.length, 0);

    // Member leaves -> only member is removed; session stays alive
    await handler.handle(3, buildLeaveBody(sid), member);
    doc = await repo.getBySessionId(sidHex);
    assert.deepEqual(doc.members, [owner.connectionId]);
    assert.equal(deletedNetplayXuids.length, 0);

    // Owner leaves when last member -> session deleted and netplay cleaned up
    await handler.handle(3, buildLeaveBody(sid), owner);
    assert.equal(await repo.getBySessionId(sidHex), null);
    assert.deepEqual(deletedNetplayXuids, [ownerXuid.toString(16).padStart(16, '0')]);

    owner.destroy();
    member.destroy();
    outsider.destroy();
  });
});
