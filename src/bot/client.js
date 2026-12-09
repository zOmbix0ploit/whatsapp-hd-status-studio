import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import pino from 'pino';
import { config, normalizeJid, normalizePhoneDigits } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * Format an 8-character pairing code as XXXX-XXXX for display.
 */
function formatPairingCode(code) {
  if (!code) return null;
  const clean = String(code).trim();
  if (clean.length === 8 && !clean.includes('-')) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}

class WhatsAppClient extends EventEmitter {
  constructor() {
    super();
    this.sock = null;
    this.status = 'connecting'; // connecting | waiting_qr | connected | reconnecting | logged_out
    this.qrDataUrl = null;
    this.qrRaw = null;
    this.pairingCode = null;
    this.user = null;
    this.lastError = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.isStarting = false;
    this.isShuttingDown = false;
    this.autoPairAttempted = false;
    this.readyForPairing = false;
    this.saveQueue = Promise.resolve();
    this.messageHandler = null;
    this.baileysLogger = pino({ level: config.logLevel === 'debug' || config.logLevel === 'trace' ? config.logLevel : 'silent' });
  }

  /**
   * Register the incoming message handler callback attached to each socket instance.
   */
  setMessageHandler(handler) {
    this.messageHandler = handler;
  }

  getPublicState() {
    return {
      status: this.status,
      connected: this.status === 'connected',
      user: this.user,
      qrDataUrl: this.qrDataUrl,
      pairingCode: this.pairingCode,
      lastError: this.lastError,
      ownerJid: this.getDefaultTargetJid(),
      statusJidCount: config.statusJidList.length,
    };
  }

  getSelfJid() {
    return this.user?.jid || null;
  }

  getDefaultTargetJid() {
    return config.ownerJid || this.getSelfJid();
  }

  /**
   * Start or restart the Baileys WhatsApp socket connection.
   */
  async start() {
    if (this.isStarting || this.isShuttingDown) return;
    this.isStarting = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      await fs.mkdir(config.authDir, { recursive: true });
      const { state, saveCreds } = await useMultiFileAuthState(config.authDir);

      let version;
      try {
        const fetched = await fetchLatestBaileysVersion();
        version = fetched.version;
        logger.info({ version: version.join('.'), isLatest: fetched.isLatest }, 'Resolved WhatsApp Web version');
      } catch (err) {
        logger.warn({ err }, 'Could not fetch latest Baileys version; using bundled fallback');
      }

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, this.baileysLogger),
        },
        logger: this.baileysLogger,
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: false,
      });

      this.sock = sock;
      this.autoPairAttempted = false;
      this.readyForPairing = false;

      sock.ev.on('creds.update', () => {
        if (this.sock !== sock) return;
        this.saveQueue = this.saveQueue
          .then(async () => {
            if (this.sock !== sock) return;
            await fs.mkdir(config.authDir, { recursive: true });
            await saveCreds();
          })
          .catch((err) => {
            logger.debug({ message: err?.message }, 'Ignored trailing creds save error');
          });
      });

      sock.ev.on('connection.update', async (update) => {
        // Ignore stale events from replaced socket instances
        if (this.sock !== sock) return;
        await this.#handleConnectionUpdate(sock, update);
      });

      sock.ev.on('messages.upsert', async (event) => {
        if (this.sock !== sock || !this.messageHandler) return;
        try {
          await this.messageHandler(sock, event);
        } catch (err) {
          logger.error({ err }, 'Unhandled error in WhatsApp message handler');
        }
      });
    } catch (err) {
      logger.error({ err }, 'Failed to initialize WhatsApp socket');
      this.lastError = err.message;
      this.#scheduleReconnect();
    } finally {
      this.isStarting = false;
    }
  }

  /**
   * Request an 8-digit WhatsApp pairing code for the provided phone number.
   */
  async requestPairingCode(phoneInput, allowResetRetry = true) {
    const digits = normalizePhoneDigits(phoneInput);
    if (digits.length < 7 || digits.length > 15) {
      throw new Error('Enter a valid phone number with country code (7-15 digits, e.g. 94726920926)');
    }

    if (!this.sock) {
      await this.start();
    }

    if (!this.sock) {
      throw new Error('WhatsApp socket is not initialized yet. Try again in a moment.');
    }

    if (this.sock.authState.creds.registered) {
      throw new Error('WhatsApp is already linked. Click Logout / Relink first to pair a new device.');
    }

    // Wait until Baileys completes the Noise handshake and emits its first QR/pairing-ready state
    const deadline = Date.now() + 12000;
    while (!this.readyForPairing && Date.now() < deadline) {
      if (this.status === 'connected' || this.sock?.authState?.creds?.registered) {
        throw new Error('WhatsApp is already linked.');
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!this.readyForPairing) {
      throw new Error('WhatsApp handshake is still initializing. Please try again in a few seconds.');
    }

    try {
      const rawCode = await this.sock.requestPairingCode(digits);
      const formatted = formatPairingCode(rawCode);
      this.pairingCode = formatted;
      this.lastError = null;
      logger.info({ phone: digits, pairingCode: formatted }, 'Generated WhatsApp pairing code');
      this.#emitState();
      return formatted;
    } catch (err) {
      // Recover automatically if unregistered auth_info state is corrupted
      if (allowResetRetry && !this.sock?.authState?.creds?.registered) {
        logger.warn({ message: err?.message }, 'Pairing code failed; resetting unregistered auth state and retrying once');
        await this.#disposeSocket(this.sock);
        await this.#resetAuthDir();
        await this.start();
        return this.requestPairingCode(digits, false);
      }

      const msg = err?.message || 'WhatsApp rejected pairing code request';
      throw new Error(`${msg}. Please wait a moment and try again.`);
    }
  }

  /**
   * Log out the active WhatsApp session, wipe ./auth_info, and restart for fresh linking.
   */
  async logoutAndRelink() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const activeSock = this.sock;
    if (activeSock) {
      try {
        await activeSock.logout();
      } catch {
        // Ignore errors if socket is already closed
      }
      await this.#disposeSocket(activeSock);
    }

    await this.#resetAuthDir();
    this.user = null;
    this.qrDataUrl = null;
    this.qrRaw = null;
    this.pairingCode = null;
    this.lastError = null;
    this.reconnectAttempts = 0;
    this.status = 'waiting_qr';
    this.#emitState();

    await this.start();
  }

  /**
   * Send an optimized image or video directly from disk using { url: filePath }.
   */
  async sendMedia({ targetJid, filePath, mediaType, caption = '', deliveryMode = 'chat' }) {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp is not connected. Please link your device first.');
    }

    const mediaPayload =
      mediaType === 'video'
        ? { video: { url: filePath }, mimetype: 'video/mp4', caption }
        : { image: { url: filePath }, mimetype: 'image/jpeg', caption };

    if (deliveryMode === 'status') {
      const selfJid = this.getSelfJid();
      const statusSet = new Set(config.statusJidList);
      if (config.ownerJid) statusSet.add(config.ownerJid);
      if (selfJid) statusSet.add(selfJid);

      const statusJidList = [...statusSet].filter(Boolean);
      if (statusJidList.length === 0) {
        throw new Error('STATUS_JID_LIST is empty and no self JID is available for status@broadcast');
      }

      if (config.statusJidList.length === 0) {
        logger.warn(
          { statusJidList },
          'STATUS_JID_LIST is not configured; status@broadcast will only be visible to owner/self JID'
        );
      }

      return this.sock.sendMessage('status@broadcast', mediaPayload, { statusJidList });
    }

    const destination = normalizeJid(targetJid) || this.getDefaultTargetJid();
    if (!destination) {
      throw new Error('No target WhatsApp JID resolved. Provide a target number or set OWNER_JID.');
    }

    return this.sock.sendMessage(destination, mediaPayload);
  }

  /**
   * Gracefully shut down the socket without deleting auth credentials.
   */
  async shutdown() {
    this.isShuttingDown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // Ignore
      }
      this.sock = null;
      this.readyForPairing = false;
    }
  }

  async #handleConnectionUpdate(sock, update) {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      this.qrRaw = qr;
      this.readyForPairing = true;
      this.status = 'waiting_qr';
      this.lastError = null;
      try {
        this.qrDataUrl = await QRCode.toDataURL(qr, {
          width: 320,
          margin: 2,
          color: { dark: '#09090b', light: '#ffffff' },
        });
      } catch (err) {
        logger.warn({ err }, 'Failed to render QR data URL');
      }

      logger.info('New WhatsApp QR code generated (scan via Web Studio or terminal)');
      qrcodeTerminal.generate(qr, { small: true });
      this.#emitState();

      // Trigger optional auto-pairing ONLY after socket handshake is ready
      if (config.phoneNumber && !sock.authState.creds.registered && !this.autoPairAttempted) {
        this.autoPairAttempted = true;
        setTimeout(() => {
          if (this.sock === sock && !sock.authState.creds.registered && this.status !== 'connected') {
            this.requestPairingCode(config.phoneNumber).catch((err) => {
              logger.warn({ message: err.message }, 'Startup auto-pairing skipped (use QR or request manually)');
            });
          }
        }, 1000).unref?.();
      }
    }

    if (connection === 'open') {
      this.reconnectAttempts = 0;
      this.qrDataUrl = null;
      this.qrRaw = null;
      this.pairingCode = null;
      this.lastError = null;

      const normalizedJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
      const phone = normalizedJid ? normalizedJid.split('@')[0] : '';

      this.user = {
        jid: normalizedJid,
        phone,
        name: sock.user?.name || 'WhatsApp User',
      };
      this.status = 'connected';
      logger.info({ user: this.user }, 'WhatsApp connection established');
      this.#emitState();
    }

    if (connection === 'close') {
      const statusCode =
        (lastDisconnect?.error instanceof Boom ? lastDisconnect.error.output?.statusCode : null) ??
        lastDisconnect?.error?.output?.statusCode;
      const reasonMsg = lastDisconnect?.error?.message || 'Connection closed';
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;

      logger.warn({ statusCode, isLoggedOut, reason: reasonMsg }, 'WhatsApp connection closed');

      if (this.isShuttingDown) return;

      this.sock = null;
      this.readyForPairing = false;

      if (isLoggedOut) {
        this.status = 'logged_out';
        this.user = null;
        this.qrDataUrl = null;
        this.qrRaw = null;
        this.pairingCode = null;
        this.lastError = 'Session logged out from WhatsApp. Ready to relink.';
        this.#emitState();

        await this.#resetAuthDir();
        this.reconnectAttempts = 0;
        this.reconnectTimer = setTimeout(() => {
          this.status = 'waiting_qr';
          this.#emitState();
          this.start();
        }, 1500);
        this.reconnectTimer.unref?.();
        return;
      }

      this.lastError = reasonMsg;
      this.#scheduleReconnect();
    }
  }

  #scheduleReconnect() {
    if (this.isShuttingDown) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }

    this.reconnectAttempts += 1;
    const delayMs = Math.min(30000, 1000 * 2 ** Math.min(this.reconnectAttempts - 1, 5));
    this.status = 'reconnecting';
    this.#emitState();

    logger.info({ attempt: this.reconnectAttempts, delayMs }, 'Scheduling WhatsApp reconnect');

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async #disposeSocket(sock) {
    if (this.sock === sock) {
      this.sock = null;
      this.readyForPairing = false;
    }
    if (sock) {
      try {
        sock.ev.removeAllListeners?.('creds.update');
        sock.ev.removeAllListeners?.('connection.update');
        sock.ev.removeAllListeners?.('messages.upsert');
      } catch {
        // Ignore
      }
      try {
        sock.end(undefined);
      } catch {
        // Ignore
      }
    }
    await this.saveQueue.catch(() => {});
  }

  async #resetAuthDir() {
    try {
      await this.saveQueue.catch(() => {});
      await fs.mkdir(config.authDir, { recursive: true });
      const entries = await fs.readdir(config.authDir);
      await Promise.all(
        entries.map((entry) =>
          fs.rm(path.join(config.authDir, entry), { recursive: true, force: true })
        )
      );
      logger.info('Cleared WhatsApp auth_info state');
    } catch (err) {
      logger.error({ err }, 'Failed to reset auth_info directory');
    }
  }

  #emitState() {
    this.emit('state', this.getPublicState());
  }
}

export const whatsappClient = new WhatsAppClient();
