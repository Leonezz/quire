import type { UserProfile } from "@read/protocol";

export interface UserRow {
  id: string;
  github_id: number;
  github_login: string;
  github_created_at: string | null;
  avatar_url: string | null;
  email: string | null;
  plan: string;
  accept_only_registered_aliases: number;
  created_at: string;
  delete_requested_at: string | null;
}

export async function getUser(db: D1Database, id: string): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
}

export async function hasActivePrimary(db: D1Database, userId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS x FROM addresses WHERE user_id = ? AND kind = 'primary' AND disabled_at IS NULL LIMIT 1")
    .bind(userId)
    .first();
  return row !== null;
}

export async function profileOf(db: D1Database, u: UserRow): Promise<UserProfile> {
  return {
    id: u.id,
    githubLogin: u.github_login,
    avatarUrl: u.avatar_url,
    email: u.email,
    plan: "free",
    createdAt: u.created_at,
    deleteRequestedAt: u.delete_requested_at,
    mailEnabled: await hasActivePrimary(db, u.id),
  };
}
