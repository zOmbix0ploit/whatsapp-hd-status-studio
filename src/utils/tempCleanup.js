import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { logger } from './logger.js';

/**
 * Ensure persistent auth and temporary working directories exist.
 */
export async function ensureRuntimeDirs() {
  await fs.mkdir(config.authDir, { recursive: true });
  await fs.mkdir(config.tmpDir, { recursive: true });
}

/**
 * Purge all leftover files/directories inside ./tmp on server startup.
 */
export async function purgeStaleTmpFiles() {
  await ensureRuntimeDirs();
  let removed = 0;
  try {
    const entries = await fs.readdir(config.tmpDir);
    await Promise.all(
      entries.map(async (entry) => {
        const target = path.join(config.tmpDir, entry);
        await fs.rm(target, { recursive: true, force: true });
        removed += 1;
      })
    );
    if (removed > 0) {
      logger.info({ removed }, 'Purged stale temporary entries from ./tmp');
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to purge stale ./tmp entries');
  }
}

/**
 * Create an isolated temporary working directory for a single job.
 */
export async function createJobWorkDir(jobId) {
  const dir = path.join(config.tmpDir, jobId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Safely remove files or directories inside finally blocks without throwing.
 */
export async function safeCleanup(...targets) {
  const flat = targets.flat(Infinity).filter(Boolean);
  await Promise.all(
    flat.map(async (target) => {
      try {
        await fs.rm(target, { recursive: true, force: true });
      } catch (err) {
        logger.debug({ err, target }, 'Non-fatal temp cleanup failure');
      }
    })
  );
}

/**
 * Format byte counts into human-readable strings.
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** idx;
  return `${value.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}
