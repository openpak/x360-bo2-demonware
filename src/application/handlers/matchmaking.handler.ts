import { Injectable, Logger } from '@nestjs/common';
import { BBWriter } from '../../core/bb-writer';
import { BBReader } from '../../core/bb-reader';
import { BD_NO_ERROR, STATIC_XNKEY, TAG } from '../../core/bb-constants';
import { BBConnection } from '../../core/bb-connection';
import {
  isNatCompatible,
  isSameLan,
  normalizeNatType,
} from '../../core/nat-compatibility';
import { XboxPresClient } from '../../infrastructure/xboxpres-client';
import { DWSessionRepository } from '../../infrastructure/persistance/repositories/dw-session.repository';

@Injectable()
export class MatchmakingHandler {
  private readonly logger = new Logger('MatchmakingHandler');

  constructor(
    private xboxPres: XboxPresClient,
    private sessionRepo: DWSessionRepository,
  ) {}

  async handle(op: number, body: Buffer, conn: BBConnection): Promise<void> {
    const r = new BBReader(body);
    r.u8(); // skip op byte

    switch (op) {
      case 1:
        return this.createSession(op, r, conn);
      case 3:
        return this.leaveSession(op, r, conn);
      case 5:
        return this.searchSessions(op, r, conn);
      case 12:
        return this.updateSession(op, r, conn);
      default:
        conn.replyEmpty(op);
        return;
    }
  }

  private parseSessionFields(r: BBReader): {
    xnaddr: Buffer;
    flags: number;
    publicSlots: number;
    sessionId: bigint;
    xnkey: Buffer;
    intFields: number[];
    floatField?: number;
    intFields2: number[];
  } {
    const xnaddr = r.blob();
    const flags = r.u32();
    const publicSlots = r.u32();
    const sessionId = r.u64();
    const xnkey = r.blob();

    const intFields: number[] = [];
    for (let i = 0; i < 8; i++) {
      intFields.push(r.i32());
    }

    let floatField: number | undefined;
    let intFields2: number[] = [];
    if (r.remaining > 0 && r.peekTag() === 0x0d) {
      floatField = r.f32();
      intFields2 = [];
      for (let i = 0; i < 4; i++) {
        intFields2.push(r.i32());
      }
    }

    return { xnaddr, flags, publicSlots, sessionId, xnkey, intFields, floatField, intFields2 };
  }

  private async createSession(op: number, r: BBReader, conn: BBConnection): Promise<void> {
    const w = new BBWriter();
    try {
      if (!BBConnection.isPrimaryOwnerForXuid(conn)) {
        this.logger.warn(
          `[CREATE SESSION DENIED] conn=${conn.id} claimed xuid=${conn.xuid.toString(16)} owned by another live connection`,
        );
        conn.replyEmpty(op);
        return;
      }

      const fields = this.parseSessionFields(r);
      const xuidHex = conn.xuid.toString(16).padStart(16, '0');
      const sessionIdHex = fields.sessionId.toString(16).padStart(16, '0');

      await this.sessionRepo.create({
        sessionId: sessionIdHex,
        xuid: xuidHex,
        ownerConnId: conn.connectionId,
        members: [conn.connectionId],
        hostIp: conn.remoteIp || '',
        localIp: conn.player.localIp || '',
        natType: normalizeNatType(conn.player.natType),
        macAddress: conn.player.macAddress || undefined,
        macAddressStr: conn.player.macAddressStr,
        port: 36000,
        flags: fields.flags,
        publicSlots: fields.publicSlots,
        privateSlots: 0,
        titleId: conn.player.titleId,
        xnkey: Buffer.from(fields.xnkey),
        xnaddr: Buffer.from(fields.xnaddr),
        intFields: fields.intFields,
        floatField: fields.floatField,
        intFields2: fields.intFields2,
      });

      this.logger.log(`[CREATE SESSION] xuid=${xuidHex} sid=${sessionIdHex} conn=${conn.id} flags=${fields.flags} intFields=[${fields.intFields.join(',')}] float=${fields.floatField ?? 'none'} intFields2=[${fields.intFields2.join(',')}]`);

      w.u64(fields.sessionId);
      conn.sendTaskReply(op, w.toBuffer(), 1);
    } catch (err) {
      this.logger.error(`createSession: ${err}`);
      conn.replyEmpty(op);
    }
  }

  private async leaveSession(op: number, r: BBReader, conn: BBConnection): Promise<void> {
    try {
      const xuidHex = conn.xuid.toString(16).padStart(16, '0');
      let sessionIdHex: string | null = null;

      if (r.remaining > 0) {
        const tag = r.peekTag();
        if (tag === TAG.U64) {
          sessionIdHex = r.u64().toString(16).padStart(16, '0');
        } else if (tag === TAG.BLOB) {
          const blob = r.blob();
          if (blob.length === 8) {
            sessionIdHex = blob.readBigUInt64LE(0).toString(16).padStart(16, '0');
          }
        }
      }

      if (sessionIdHex) {
        const res = await this.sessionRepo.removeMember(sessionIdHex, conn.connectionId);
        if (res.deleted && res.wasOwner && !BBConnection.hasOtherLiveConnectionForXuid(conn)) {
          await this.xboxPres.deleteSession(xuidHex);
        }
      } else {
        const res = await this.sessionRepo.removeMemberFromAll(conn.connectionId);
        if (res.deletedOwnedCount > 0 && !BBConnection.hasOtherLiveConnectionForXuid(conn)) {
          await this.xboxPres.deleteSession(xuidHex);
        }
      }
    } catch (err) {
      this.logger.error(`leaveSession: ${err}`);
    }
    conn.replyEmpty(op);
  }

  private async searchSessions(op: number, r: BBReader, conn: BBConnection): Promise<void> {
    const w = new BBWriter();
    try {
      // Parse search params (mode, skip, max) — extra data is ignored
      let mode = 0, skip = 0, maxResults = 50;
      if (r.remaining > 0 && r.peekTag() === 0x08) mode = r.u32();
      if (r.remaining > 0 && r.peekTag() === 0x08) skip = r.u32();
      if (r.remaining > 0 && r.peekTag() === 0x08) maxResults = r.u32();

      // Parse remaining search filters (i32 fields after mode/skip/max)
      const searchFilters: number[] = [];
      while (r.remaining > 0 && r.peekTag() === 0x07) {
        searchFilters.push(r.i32());
      }
      if (searchFilters.length > 0) {
        this.logger.log(`searchFilters: [${searchFilters.join(',')}]`);
      }

      const searcherXuid = conn.xuid.toString(16).padStart(16, '0');
      const searcherMac = (conn.player.macAddressStr || '').toLowerCase().replace(/:/g, '');
      const allResults = await this.xboxPres.searchSessions(searcherXuid, maxResults);

      // Filter out searcher's own sessions by MAC or XUID
      const results = allResults.filter((sess) => {
        const sessMac = (sess.macAddress || '').toLowerCase().replace(/:/g, '');
        if (searcherMac && sessMac === searcherMac) {
          return false;
        }
        if (sess.xuid && sess.xuid.toLowerCase() === searcherXuid.toLowerCase()) {
          return false;
        }
        return true;
      });

      this.logger.log(`searchSessions: xuid=${searcherXuid} mac=${searcherMac} mode=${mode} max=${maxResults} → ${results.length} sessions (filtered from ${allResults.length})`);

      // Batch-fetch all stored sessions in one query
      const sidHexes = results.map((sess) => BigInt('0x' + (sess.sessionId || '0')).toString(16).padStart(16, '0'));
      const storedSessions = await this.sessionRepo.getBySessionIds(sidHexes);
      const storedMap = new Map<string, any>();
      for (const s of storedSessions) {
        if (s.sessionId) storedMap.set(s.sessionId, s);
      }

      let writtenCount = 0;
      for (const sess of results) {
        // Session ID
        const sid = BigInt('0x' + (sess.sessionId || '0'));
        const sidHex = sid.toString(16).padStart(16, '0');

        // Look up stored session data for XNADDR, XNKEY + fields
        const stored = storedMap.get(sidHex) || null;

        // Enforce NAT compatibility (strict x strict and strict x moderate refused; same-LAN exception)
        const hostNat = stored?.natType ?? sess.natType ?? 0;
        const clientNat = conn.player.natType ?? 0;
        const sameLan = isSameLan(
          sess.hostAddress || stored?.hostIp,
          conn.remoteIp,
          stored?.localIp,
          conn.player.localIp,
        );
        if (!isNatCompatible(hostNat, clientNat, sameLan)) {
          this.logger.debug(`  skipping sid=${sidHex} due to NAT incompatibility (host=${hostNat} client=${clientNat})`);
          continue;
        }

        // Always rebuild XNADDR from API data — game sends zeros in op=1
        const xnaddr = Buffer.alloc(42);
        xnaddr.writeUInt32BE(1, 0);
        const macStr = sess.macAddress || '';
        const cleanMac = macStr.replace(/:/g, '');
        if (cleanMac.length >= 12) {
          const macBytes = Buffer.from(cleanMac, 'hex');
          for (let i = 0; i < 6; i++) {
            xnaddr[20 + i] = macBytes[5 - i];
          }
        }
        const port = sess.port || 36000;
        xnaddr.writeUInt16LE(port, 26);
        const hostIp = sess.hostAddress || '0.0.0.0';
        const ipParts = hostIp.split('.').map(Number);
        if (ipParts.length === 4) {
          xnaddr[28] = ipParts[3]; xnaddr[29] = ipParts[2];
          xnaddr[30] = ipParts[1]; xnaddr[31] = ipParts[0];
          xnaddr[32] = ipParts[3]; xnaddr[33] = ipParts[2];
          xnaddr[34] = ipParts[1]; xnaddr[35] = ipParts[0];
        }
        xnaddr.writeUInt32LE(0x3e8, 36);

        const xnkey = stored?.xnkey ? Buffer.from(stored.xnkey) : STATIC_XNKEY;
        if (xnkey.length < 16) {
          const padded = Buffer.alloc(16);
          xnkey.copy(padded);
        }

        // Build response matching Python format:
        // 1. BLOB XNADDR (42 bytes)
        w.blob(xnaddr);
        // 2. BLOB 8-byte value (session nonce — session ID as LE bytes)
        const nonce = Buffer.alloc(8);
        nonce.writeBigUInt64LE(sid, 0);
        w.blob(nonce);
        // 3-5. U32 × 3
        w.u32(0);
        w.u32(0);
        w.u32(0);
        // 6. U64 session_id
        w.u64(sid);
        // 7. BLOB XNKEY (16 bytes)
        w.blob(xnkey);
        // 8-15. I32 × 8 — preserve stored session intFields without overwriting with searcher filters
        const intFields =
          Array.isArray(stored?.intFields) && stored.intFields.length > 0
            ? [...stored.intFields]
            : [sess.flags || 0x3e8, 0, 0x82c, 0, 0, 0, 0, 0];
        for (let i = 0; i < 8; i++) w.i32(intFields[i] || 0);
        // 16. FLOAT
        w.f32(stored?.floatField || 0);
        // 17-20. I32 × 4
        const intFields2 = stored?.intFields2 || [0, 0, 0, 0];
        for (let i = 0; i < 4; i++) w.i32(intFields2[i] || 0);

        writtenCount++;
        this.logger.log(`  session sid=${sidHex} host=${sess.hostAddress}:${sess.port} mac=${sess.macAddress} xnkey=${stored?.xnkey ? 'stored' : 'static'} intFields=[${intFields.join(',')}] intFields2=[${intFields2.join(',')}]`);
      }
      conn.sendTaskReply(op, w.toBuffer(), writtenCount);
    } catch (err) {
      this.logger.error(`searchSessions: ${err}`);
      conn.replyEmpty(op);
    }
  }

  private async updateSession(op: number, r: BBReader, conn: BBConnection): Promise<void> {
    // op=12 body format may differ from op=1 — parse what we can, ignore errors
    try {
      const fields = this.parseSessionFields(r);
      const xuidHex = conn.xuid.toString(16).padStart(16, '0');
      const sessionIdHex = fields.sessionId.toString(16).padStart(16, '0');
      const updated = await this.sessionRepo.update(
        sessionIdHex,
        conn.connectionId,
        xuidHex,
        {
          xnkey: Buffer.from(fields.xnkey),
          xnaddr: Buffer.from(fields.xnaddr),
          intFields: fields.intFields,
          floatField: fields.floatField,
          intFields2: fields.intFields2,
        },
      );
      if (!updated) {
        this.logger.warn(
          `[UPDATE SESSION DENIED] conn=${conn.id} xuid=${xuidHex} does not own sid=${sessionIdHex}`,
        );
      }
    } catch {
      // Parse may fail — op=12 format can differ from op=1
      // Python code also catches and ignores, then replies empty
    }
    conn.replyEmpty(op);
  }

  async onDisconnect(conn: BBConnection): Promise<void> {
    const xuidHex = conn.xuid.toString(16).padStart(16, '0');
    const deletedOwned = await this.sessionRepo.deleteByOwnerConnId(conn.connectionId);
    const memberCleanup = await this.sessionRepo.removeMemberFromAll(conn.connectionId);
    if (
      (deletedOwned > 0 || memberCleanup.deletedOwnedCount > 0) &&
      !BBConnection.hasOtherLiveConnectionForXuid(conn)
    ) {
      await this.xboxPres.deleteSession(xuidHex);
    }
  }
}
