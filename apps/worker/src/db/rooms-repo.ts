/** Maps public room codes to Durable Object ids. Codes can be reused after expiry. */
export class RoomsRepository {
  constructor(private readonly db: D1Database) {}

  /** Claims `code` for `doId`. Returns false if an unexpired room already holds the code. */
  async claim(code: string, doId: string, now: number, expiresAt: number): Promise<boolean> {
    const result = await this.db
      .prepare(
        `INSERT INTO rooms (code, do_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (code) DO UPDATE SET do_id = excluded.do_id, created_at = excluded.created_at,
           expires_at = excluded.expires_at
         WHERE rooms.expires_at < ?3`,
      )
      .bind(code, doId, now, expiresAt)
      .run();
    return result.meta.changes === 1;
  }

  async release(code: string, doId: string): Promise<void> {
    await this.db.prepare("DELETE FROM rooms WHERE code = ? AND do_id = ?").bind(code, doId).run();
  }

  async find(code: string, now: number): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT do_id FROM rooms WHERE code = ? AND expires_at >= ?")
      .bind(code, now)
      .first<{ do_id: string }>();
    return row?.do_id ?? null;
  }
}
