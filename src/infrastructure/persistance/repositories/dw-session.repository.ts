import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DWSession, DWSessionDocument } from '../models/dw-session.schema';

@Injectable()
export class DWSessionRepository {
  constructor(
    @InjectModel(DWSession.name) private model: Model<DWSessionDocument>,
  ) {}

  private toBuffer(data: any): Buffer | null {
    if (!data) return null;
    if (Buffer.isBuffer(data)) return data;
    if (data && typeof data === 'object' && data.buffer) {
      return Buffer.from(data.buffer);
    }
    if (data && typeof data === 'object' && data.subarray) {
      return Buffer.from(data.subarray());
    }
    try {
      return Buffer.from(data);
    } catch {
      return null;
    }
  }

  async create(
    session: Partial<DWSession> & {
      sessionId: string;
      xuid: string;
      ownerConnId: string;
    },
  ): Promise<void> {
    const existing = await this.model.findOne({ sessionId: session.sessionId }).lean().exec() as any;
    if (existing) {
      const ownerMismatch =
        (existing.ownerConnId && existing.ownerConnId !== session.ownerConnId) ||
        existing.xuid !== session.xuid;
      if (ownerMismatch) {
        throw new Error(
          `Session ${session.sessionId} already exists and is owned by another connection`,
        );
      }
    }

    const members =
      Array.isArray(session.members) && session.members.length > 0
        ? Array.from(new Set(session.members))
        : [session.ownerConnId];

    await this.model.findOneAndUpdate(
      { sessionId: session.sessionId },
      { ...session, members },
      { upsert: true, new: true },
    ).exec();
  }

  async getByXuid(xuid: string): Promise<any | null> {
    const doc = await this.model.findOne({ xuid }).lean().exec() as any;
    if (doc) {
      doc.xnkey = this.toBuffer(doc.xnkey);
      doc.xnaddr = this.toBuffer(doc.xnaddr);
    }
    return doc;
  }

  async getBySessionId(sessionId: string): Promise<any | null> {
    const doc = await this.model.findOne({ sessionId }).lean().exec() as any;
    if (doc) {
      doc.xnkey = this.toBuffer(doc.xnkey);
      doc.xnaddr = this.toBuffer(doc.xnaddr);
    }
    return doc;
  }

  async getBySessionIds(sessionIds: string[]): Promise<any[]> {
    const docs = await this.model.find({ sessionId: { $in: sessionIds } }).lean().exec() as any[];
    for (const doc of docs) {
      doc.xnkey = this.toBuffer(doc.xnkey);
      doc.xnaddr = this.toBuffer(doc.xnaddr);
    }
    return docs;
  }

  async update(
    sessionId: string,
    ownerConnId: string,
    ownerXuid: string,
    updates: Partial<DWSession>,
  ): Promise<boolean> {
    const res = await this.model.updateOne(
      { sessionId, ownerConnId, xuid: ownerXuid },
      updates,
    ).exec();
    const matched = (res as any)?.matchedCount ?? (res as any)?.modifiedCount ?? 0;
    return matched > 0;
  }

  async addMember(sessionId: string, memberConnId: string): Promise<boolean> {
    const doc = await this.model.findOne({ sessionId }).lean().exec() as any;
    if (!doc) return false;
    const members: string[] = Array.isArray(doc.members) ? [...doc.members] : [];
    if (!members.includes(memberConnId)) {
      members.push(memberConnId);
      await this.model.updateOne({ sessionId }, { members }).exec();
    }
    return true;
  }

  async removeMember(
    sessionId: string,
    memberConnId: string,
  ): Promise<{ removed: boolean; deleted: boolean; wasOwner: boolean; xuid?: string }> {
    const doc = await this.model.findOne({ sessionId }).lean().exec() as any;
    if (!doc) {
      return { removed: false, deleted: false, wasOwner: false };
    }

    const members: string[] = Array.isArray(doc.members) ? [...doc.members] : [];
    const wasOwner = doc.ownerConnId === memberConnId;
    const isMember = members.includes(memberConnId);

    if (!wasOwner && !isMember) {
      return { removed: false, deleted: false, wasOwner: false };
    }

    const remaining = members.filter((m) => m !== memberConnId);
    if (remaining.length === 0) {
      await this.model.deleteOne({ sessionId }).exec();
      return { removed: true, deleted: true, wasOwner, xuid: doc.xuid };
    }

    const updates: Partial<DWSession> = { members: remaining };
    if (wasOwner) {
      updates.ownerConnId = remaining[0];
    }
    await this.model.updateOne({ sessionId }, updates).exec();
    return { removed: true, deleted: false, wasOwner, xuid: doc.xuid };
  }

  async removeMemberFromAll(
    memberConnId: string,
  ): Promise<{ deletedOwnedCount: number; removedCount: number }> {
    const docs = await this.model
      .find({ $or: [{ ownerConnId: memberConnId }, { members: memberConnId }] })
      .lean()
      .exec() as any[];

    let deletedOwnedCount = 0;
    let removedCount = 0;

    for (const doc of docs) {
      const res = await this.removeMember(doc.sessionId, memberConnId);
      if (res.removed) removedCount++;
      if (res.deleted && res.wasOwner) deletedOwnedCount++;
    }

    return { deletedOwnedCount, removedCount };
  }

  async delete(sessionId: string): Promise<void> {
    await this.model.deleteOne({ sessionId }).exec();
  }

  async deleteByOwnerConnId(ownerConnId: string): Promise<number> {
    const res = await this.model.deleteMany({ ownerConnId }).exec();
    return (res as any)?.deletedCount ?? 0;
  }

  async deleteByXuid(xuid: string): Promise<void> {
    await this.model.deleteMany({ xuid }).exec();
  }
}
