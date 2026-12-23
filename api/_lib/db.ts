// TiDB 连接池（Vercel Serverless 全局复用）与自动建表
import mysql, { Pool, RowDataPacket } from 'mysql2/promise';

let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    const uri = process.env.TIDB_URL || '';
    if (!uri) throw new Error('TIDB_URL 未配置');
    pool = mysql.createPool({
      uri,
      ssl: { rejectUnauthorized: false },
      waitForConnections: true,
      connectionLimit: 4,
      queueLimit: 0,
      connectTimeout: 12000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
    });
  }
  return pool;
}

export async function q<T = RowDataPacket[]>(sql: string, params: any[] = []): Promise<T> {
  const [rows] = await getPool().execute(sql, params);
  return rows as T;
}

let schemaReady: Promise<void> | null = null;

export function ensureSchema(): Promise<void> {
  if (!schemaReady) schemaReady = buildSchema().catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}

async function buildSchema() {
  const p = getPool();
  const ddl = [
    `CREATE TABLE IF NOT EXISTS war_leaderboard (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      player_name VARCHAR(40) NOT NULL,
      score INT NOT NULL DEFAULT 0,
      result VARCHAR(12) NOT NULL DEFAULT 'win',
      mode VARCHAR(12) NOT NULL DEFAULT 'pve',
      difficulty VARCHAR(12) NOT NULL DEFAULT 'veteran',
      kills INT NOT NULL DEFAULT 0,
      lost INT NOT NULL DEFAULT 0,
      deployed INT NOT NULL DEFAULT 0,
      duration INT NOT NULL DEFAULT 0,
      captured INT NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_mode_score (mode, score DESC),
      INDEX idx_created (created_at DESC)
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS war_rooms (
      code VARCHAR(8) NOT NULL PRIMARY KEY,
      seed INT NOT NULL DEFAULT 1337,
      mode VARCHAR(12) NOT NULL DEFAULT 'pvp',
      status VARCHAR(12) NOT NULL DEFAULT 'waiting',
      host_id VARCHAR(48) NOT NULL,
      host_name VARCHAR(40) NOT NULL,
      max_players INT NOT NULL DEFAULT 2,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      started_at DATETIME NULL,
      finished_at DATETIME NULL
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS war_room_players (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      room_code VARCHAR(8) NOT NULL,
      session_id VARCHAR(48) NOT NULL,
      player_name VARCHAR(40) NOT NULL,
      team VARCHAR(8) NOT NULL DEFAULT 'blue',
      ready TINYINT NOT NULL DEFAULT 0,
      joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_room_session (room_code, session_id),
      INDEX idx_room (room_code)
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS war_room_events (
      seq BIGINT AUTO_INCREMENT PRIMARY KEY,
      room_code VARCHAR(8) NOT NULL,
      session_id VARCHAR(48) NOT NULL,
      team VARCHAR(8) NOT NULL,
      type VARCHAR(24) NOT NULL,
      payload TEXT NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      INDEX idx_room_seq (room_code, seq)
    ) ENGINE=InnoDB`,
  ];
  // 4 条 DDL 并行下发，冷启动从 4 次跨区 RTT 降到 1 次
  await Promise.all(ddl.map(sql => p.execute(sql)));
}

export function now(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

export function randomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}
