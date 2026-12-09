import 'dotenv/config';
import path from 'node:path';

/**
 * Normalize a phone number or WhatsApp JID into a standard JID string.
 * Returns null if the input is empty or invalid.
 */
export function normalizeJid(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (trimmed.includes('@')) {
    return trimmed;
  }

  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7) return null;
  return `${digits}@s.whatsapp.net`;
}

/**
 * Normalize a phone number into raw digits (country code + number).
 */
export function normalizePhoneDigits(input) {
  if (!input || typeof input !== 'string') return '';
  return input.replace(/\D/g, '');
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseJidList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const seen = new Set();
  const list = [];
  for (const part of raw.split(',')) {
    const jid = normalizeJid(part);
    if (jid && !seen.has(jid)) {
      seen.add(jid);
      list.push(jid);
    }
  }
  return list;
}

const rootDir = process.cwd();

export const config = {
  port: parsePositiveInt(process.env.PORT, 3000),
  dashboardPassword: (process.env.DASHBOARD_PASSWORD || '').trim(),
  phoneNumber: normalizePhoneDigits(process.env.PHONE_NUMBER || ''),
  ownerJid: normalizeJid(process.env.OWNER_JID || ''),
  maxConcurrentJobs: parsePositiveInt(process.env.MAX_CONCURRENT_JOBS, 1),
  logLevel: (process.env.LOG_LEVEL || 'info').trim(),
  statusJidList: parseJidList(process.env.STATUS_JID_LIST || ''),
  authDir: path.resolve(rootDir, 'auth_info'),
  tmpDir: path.resolve(rootDir, 'tmp'),
  publicDir: path.resolve(rootDir, 'public'),
  maxUploadBytes: 300 * 1024 * 1024, // 300 MB
  maxClipBytes: Math.floor(15.5 * 1024 * 1024), // 15.5 MB safety guard
  downloadTtlMs: 15 * 60 * 1000, // 15 min TTL for browser-downloadable outputs
};
