import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { logger } from './logger.js';
import { safeCleanup } from './tempCleanup.js';

const MAX_JOB_HISTORY = 30;

/**
 * Memory-safe bounded-concurrency job queue for media encoding and delivery.
 * Processes MAX_CONCURRENT_JOBS (default 1) at a time to prevent OOM crashes.
 */
export class JobQueue extends EventEmitter {
  constructor(concurrency = config.maxConcurrentJobs) {
    super();
    this.concurrency = Math.max(1, concurrency);
    this.activeCount = 0;
    this.pending = [];
    this.jobs = new Map();
    this.jobOrder = [];
    this.cleanupTimers = new Map();
  }

  /**
   * Enqueue a new media optimization job.
   * @param {object} metadata Initial job metadata
   * @param {(job: object, report: (patch: object) => void) => Promise<object>} executor
   * @returns {Promise<object>} Resolves with the completed job summary
   */
  enqueue(metadata, executor) {
    const id = metadata.id || crypto.randomUUID().slice(0, 12);
    const now = new Date().toISOString();

    const job = {
      id,
      source: metadata.source || 'web',
      fileName: metadata.fileName || 'media',
      mediaType: metadata.mediaType || 'video',
      preset: metadata.preset || '1080p',
      deliveryMode: metadata.deliveryMode || 'chat',
      caption: metadata.caption || '',
      originalSize: metadata.originalSize || 0,
      optimizedSize: 0,
      partCount: 0,
      currentPart: 0,
      progress: 0,
      stage: 'Queued',
      status: 'queued',
      outputs: [], // [{ index, fileName, size, duration, width, height, mimetype, path, expiresAt }]
      error: null,
      createdAt: now,
      updatedAt: now,
    };

    this.jobs.set(id, job);
    this.jobOrder.unshift(id);
    this.#pruneHistory();
    this.#emitJobUpdate(job);

    return new Promise((resolve, reject) => {
      this.pending.push({ job, executor, resolve, reject });
      this.#drain();
    });
  }

  /**
   * Return serialized jobs (without exposing internal disk paths).
   */
  listJobs() {
    return this.jobOrder
      .map((id) => this.jobs.get(id))
      .filter(Boolean)
      .map((job) => this.serializeJob(job));
  }

  /**
   * Retrieve an internal job record (includes output file paths for downloads).
   */
  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  /**
   * Return a client-safe snapshot of a job.
   */
  serializeJob(job) {
    const now = Date.now();
    return {
      id: job.id,
      source: job.source,
      fileName: job.fileName,
      mediaType: job.mediaType,
      preset: job.preset,
      deliveryMode: job.deliveryMode,
      caption: job.caption,
      originalSize: job.originalSize,
      optimizedSize: job.optimizedSize,
      partCount: job.partCount,
      currentPart: job.currentPart,
      progress: job.progress,
      stage: job.stage,
      status: job.status,
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      outputs: job.outputs.map((out) => ({
        index: out.index,
        fileName: out.fileName,
        size: out.size,
        duration: out.duration ?? null,
        width: out.width ?? null,
        height: out.height ?? null,
        mimetype: out.mimetype,
        downloadAvailable: Boolean(out.available && (!out.expiresAt || out.expiresAt > now)),
      })),
    };
  }

  /**
   * Mark downloadable outputs as expired and delete their backing temp directory.
   */
  async expireJobOutputs(jobId) {
    const existingTimer = this.cleanupTimers.get(jobId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.cleanupTimers.delete(jobId);
    }

    const job = this.jobs.get(jobId);
    if (!job) return;

    const dirsToClean = new Set();
    for (const out of job.outputs) {
      out.available = false;
      if (out.workDir) dirsToClean.add(out.workDir);
      if (out.path) dirsToClean.add(out.path);
    }

    if (dirsToClean.size > 0) {
      await safeCleanup([...dirsToClean]);
      this.#emitJobUpdate(job);
    }
  }

  #drain() {
    while (this.activeCount < this.concurrency && this.pending.length > 0) {
      const task = this.pending.shift();
      this.#runTask(task);
    }
  }

  async #runTask({ job, executor, resolve, reject }) {
    this.activeCount += 1;
    this.#updateJob(job, {
      status: 'processing',
      stage: 'Preparing media...',
      progress: 0,
    });

    const report = (patch) => {
      this.#updateJob(job, patch);
    };

    try {
      const result = await executor(job, report);

      const ttlExpiresAt = result?.keepOutputsForDownload
        ? Date.now() + config.downloadTtlMs
        : null;

      const outputs = (result?.outputs || []).map((out, idx) => ({
        index: idx + 1,
        fileName: out.fileName,
        size: out.size,
        duration: out.duration ?? null,
        width: out.width ?? null,
        height: out.height ?? null,
        mimetype: out.mimetype,
        path: out.path,
        workDir: result.workDir || null,
        available: Boolean(result?.keepOutputsForDownload),
        expiresAt: ttlExpiresAt,
      }));

      const totalOptimizedSize = outputs.reduce((sum, item) => sum + (item.size || 0), 0);

      this.#updateJob(job, {
        status: 'completed',
        stage: result?.stage || 'Completed',
        progress: 100,
        optimizedSize: totalOptimizedSize,
        partCount: outputs.length || job.partCount || 1,
        outputs,
      });

      if (result?.keepOutputsForDownload && outputs.length > 0) {
        const timer = setTimeout(() => {
          this.expireJobOutputs(job.id).catch((err) => {
            logger.warn({ err, jobId: job.id }, 'Failed scheduled output cleanup');
          });
        }, config.downloadTtlMs);
        timer.unref?.();
        this.cleanupTimers.set(job.id, timer);
      }

      resolve(this.serializeJob(job));
    } catch (err) {
      logger.error({ err, jobId: job.id }, 'Media job failed');
      this.#updateJob(job, {
        status: 'failed',
        stage: 'Failed',
        error: err?.message || 'Processing failed',
      });
      reject(err);
    } finally {
      this.activeCount -= 1;
      this.#drain();
    }
  }

  #updateJob(job, patch) {
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    this.#emitJobUpdate(job);
  }

  #emitJobUpdate(job) {
    this.emit('job:update', this.serializeJob(job));
  }

  #pruneHistory() {
    while (this.jobOrder.length > MAX_JOB_HISTORY) {
      const oldestId = this.jobOrder.pop();
      const oldJob = this.jobs.get(oldestId);
      if (oldJob && oldJob.status !== 'queued' && oldJob.status !== 'processing') {
        this.expireJobOutputs(oldestId).catch(() => {});
        this.jobs.delete(oldestId);
      } else if (oldestId) {
        this.jobOrder.push(oldestId);
        break;
      }
    }
  }
}

export const jobQueue = new JobQueue(config.maxConcurrentJobs);
