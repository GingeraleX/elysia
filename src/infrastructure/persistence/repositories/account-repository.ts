import type { Prisma, User } from "../../../../generated/prisma/client";
import prisma from "../prisma";

/**
 * The only module that touches the `user` table.
 *
 * Callers ask for what they need — an identity for authorization, a status for
 * the approval gate, a full row for the login flow — instead of composing
 * Prisma queries themselves, so the schema stays behind this boundary.
 */
export type AccountRecord = User;

export interface AccountIdentity {
  id: string;
  role: string;
  status: string;
  tenantId: string | null;
}

export interface AccountStatus {
  id: string;
  status: string;
}

/** The projection the admin list and the admin writes return. */
export interface AccountSummary {
  id: string;
  email: string;
  name: string | null;
  tenantId: string | null;
  role: string;
  status: string;
  approvedAt: Date | null;
  approvedBy: string | null;
}

const SUMMARY_SELECT = {
  id: true,
  email: true,
  name: true,
  tenantId: true,
  role: true,
  status: true,
  approvedAt: true,
  approvedBy: true,
} as const;

/** The projection the personal Profile/Preferences settings read and write. */
export interface AccountProfile {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  preferencesJson: string | null;
}

const PROFILE_SELECT = {
  id: true,
  email: true,
  name: true,
  avatarUrl: true,
  preferencesJson: true,
} as const;

/** The columns a personal-settings write may touch. */
export interface ProfileUpdate {
  name?: string | null;
  avatarUrl?: string | null;
  preferencesJson?: string | null;
}

export const accounts = {
  /** Full row, for flows that need the credentials or the profile. */
  findById(id: string): Promise<AccountRecord | null> {
    return prisma.user.findUnique({ where: { id } });
  },

  /** Just enough to authorize a caller; never carries the password hash. */
  findByIdentity(id: string): Promise<AccountIdentity | null> {
    return prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true, status: true, tenantId: true },
    });
  },

  findStatusById(id: string): Promise<AccountStatus | null> {
    return prisma.user.findUnique({ where: { id }, select: { id: true, status: true } });
  },

  findByEmail(email: string): Promise<AccountRecord | null> {
    return prisma.user.findUnique({ where: { email } });
  },

  create(data: Prisma.UserCreateInput): Promise<AccountRecord> {
    return prisma.user.create({ data });
  },

  update(id: string, data: Prisma.UserUpdateInput): Promise<AccountRecord> {
    return prisma.user.update({ where: { id }, data });
  },

  /** Remove an account; sessions and collection grants cascade with it. */
  remove(id: string): Promise<AccountRecord> {
    return prisma.user.delete({ where: { id } });
  },

  /** Admin list: oldest first, capped so one page cannot scan the table. */
  listForAdmin(): Promise<AccountSummary[]> {
    return prisma.user.findMany({
      orderBy: { createdAt: "asc" },
      take: 1000,
      select: SUMMARY_SELECT,
    });
  },

  /** The accounts of one tenant, for the admin access matrix and user grouping. */
  listByTenant(tenantId: string): Promise<AccountSummary[]> {
    return prisma.user.findMany({
      where: { tenantId },
      orderBy: { createdAt: "asc" },
      take: 1000,
      select: SUMMARY_SELECT,
    });
  },

  /** The personal profile + preferences, never the credentials. */
  findProfile(id: string): Promise<AccountProfile | null> {
    return prisma.user.findUnique({ where: { id }, select: PROFILE_SELECT });
  },

  updateProfile(id: string, data: ProfileUpdate): Promise<AccountProfile> {
    return prisma.user.update({ where: { id }, data, select: PROFILE_SELECT });
  },

  setRole(id: string, role: string): Promise<AccountSummary> {
    return prisma.user.update({ where: { id }, data: { role }, select: SUMMARY_SELECT });
  },

  setStatus(
    id: string,
    approval: { status: string; approvedAt: Date | null; approvedBy: string | null },
  ): Promise<AccountSummary> {
    return prisma.user.update({ where: { id }, data: approval, select: SUMMARY_SELECT });
  },
};
