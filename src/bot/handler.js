import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import crypto from 'node:crypto';
import { downloadMediaMessage, jidNormalizedUser } from '@whiskeysockets/baileys';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { jobQueue } from '../utils/queue.js';
import { createJobWorkDir, safeCleanup } from '../utils/tempCleanup.js';
import { detectMediaType, executeMediaPipeline } from '../media/pipeline.js';

/**
 * Unwrap ephemeral, viewOnce, and documentWithCaption message containers.
 */
function unwrapMessageContent(rawMessage) {
  let msg = rawMessage;
  let guard = 0;
  while (msg && guard < 5) {
    guard += 1;
    if (msg.ephemeralMessage?.message) {
      msg = msg.ephemeralMessage.message;
    } else if (msg.viewOnceMessage?.message) {
      msg = msg.viewOnceMessage.message;
    } else if (msg.viewOnceMessageV2?.message) {
      msg = msg.viewOnceMessageV2.message;
    } else if (msg.viewOnceMessageV2Extension?.message) {
      msg = msg.viewOnceMessageV2Extension.message;
    } else if (msg.documentWithCaptionMessage?.message) {
      msg = msg.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return msg || null;
}

function extractText(content) {
  if (!content) return '';
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    ''
  ).trim();
}

function extractMediaDescriptor(content) {
  if (!content) return null;

  if (content.documentMessage) {
    const doc = content.documentMessage;
    const mediaType = detectMediaType(doc.mimetype || '', doc.fileName || '');
    if (mediaType) {
      return {
        isDocument: true,
        mediaType,
        mimetype: doc.mimetype || '',
        fileName: doc.fileName || `document.${mediaType === 'video' ? 'mp4' : 'jpg'}`,
        caption: doc.caption || '',
      };
    }
  }

  if (content.videoMessage) {
    return {
      isDocument: false,
      mediaType: 'video',
      mimetype: content.videoMessage.mimetype || 'video/mp4',
      fileName: 'whatsapp-video.mp4',
      caption: content.videoMessage.caption || '',
    };
  }

  if (content.imageMessage) {
    return {
      isDocument: false,
      mediaType: 'image',
      mimetype: content.imageMessage.mimetype || 'image/jpeg',
      fileName: 'whatsapp-image.jpg',
      caption: content.imageMessage.caption || '',
    };
  }

  return null;
}

function isOwnerSender(senderJid, whatsappClient) {
  const normalizedSender = jidNormalizedUser(senderJid || '');
  const selfJid = whatsappClient.getSelfJid();
  if (config.ownerJid && normalizedSender === jidNormalizedUser(config.ownerJid)) {
    return true;
  }
  if (selfJid && normalizedSender === jidNormalizedUser(selfJid)) {
    return true;
  }
  return false;
}

function getHelpText() {
  return [
    '*StatusHD Studio — WhatsApp Bot Guide*',
    '',
    '1. *Best Quality (Recommended):* Send any photo or video as a *Document* (📎 -> Document) to bypass WhatsApp upload compression.',
    '2. *Standard Media:* You can also send a regular photo/video directly; I will still optimize it for Status.',
    '3. *Forwarding:* Tap *Forward -> My Status* on the returned HD clip(s) for zero re-compression.',
    '',
    '*Commands:*',
    '• `!help` — Show this guide',
    '• `!post` — (Owner only) Reply to or caption a media file with `!post` to upload directly to `status@broadcast`',
  ].join('\n');
}

/**
 * Stream incoming WhatsApp media directly to disk without buffering large files in RAM.
 */
async function downloadMediaToDisk(sock, msgObj, destPath) {
  const stream = await downloadMediaMessage(
    msgObj,
    'stream',
    {},
    {
      logger: pinoSilentFallback,
      reuploadRequest: sock.updateMediaMessage,
    }
  );
  await pipeline(stream, fs.createWriteStream(destPath));
  const stat = await fsPromises.stat(destPath);
  return stat.size;
}

const pinoSilentFallback = {
  level: 'silent',
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() { return this; },
};

/**
 * Create the Baileys messages.upsert handler bound to whatsappClient.
 */
export function createBotMessageHandler(whatsappClient) {
  return async function handleMessagesUpsert(sock, event) {
    if (event.type !== 'notify' || !Array.isArray(event.messages)) return;

    for (const msg of event.messages) {
      const remoteJid = msg.key?.remoteJid || '';
      if (!msg.message) continue;
      if (msg.key?.fromMe) continue;
      if (remoteJid === 'status@broadcast') continue;
      if (remoteJid.endsWith('@g.us')) continue;

      const content = unwrapMessageContent(msg.message);
      if (!content) continue;

      const text = extractText(content);
      const commandLower = text.toLowerCase();

      // !help command
      if (commandLower === '!help' || commandLower === '/help') {
        await sock.sendMessage(remoteJid, { text: getHelpText() }, { quoted: msg });
        continue;
      }

      // !post command (owner-only direct status@broadcast)
      const isPostCommand = commandLower === '!post' || commandLower.startsWith('!post ');
      let targetMsgForDownload = msg;
      let mediaDesc = extractMediaDescriptor(content);
      let deliveryMode = 'chat';
      let captionOverride = null;

      if (isPostCommand) {
        if (!isOwnerSender(remoteJid, whatsappClient)) {
          await sock.sendMessage(
            remoteJid,
            { text: '🔒 `!post` is restricted to the bot owner.' },
            { quoted: msg }
          );
          continue;
        }

        deliveryMode = 'status';
        captionOverride = text.slice(5).trim();

        // Check quoted message if !post was sent as a reply
        const contextInfo = content.extendedTextMessage?.contextInfo;
        if (!mediaDesc && contextInfo?.quotedMessage) {
          const quotedUnwrapped = unwrapMessageContent(contextInfo.quotedMessage);
          const quotedDesc = extractMediaDescriptor(quotedUnwrapped);
          if (quotedDesc) {
            mediaDesc = quotedDesc;
            targetMsgForDownload = {
              key: {
                remoteJid,
                fromMe: false,
                id: contextInfo.stanzaId,
                participant: contextInfo.participant,
              },
              message: quotedUnwrapped,
            };
          }
        }

        if (!mediaDesc) {
          await sock.sendMessage(
            remoteJid,
            { text: 'ℹ️ Attach a photo/video (or reply to one) with `!post` to publish directly to Status.' },
            { quoted: msg }
          );
          continue;
        }
      }

      if (!mediaDesc) continue;

      const jobId = crypto.randomUUID().slice(0, 12);
      const workDir = await createJobWorkDir(jobId);
      const ext = path.extname(mediaDesc.fileName) || (mediaDesc.mediaType === 'video' ? '.mp4' : '.jpg');
      const inputPath = path.join(workDir, `source${ext}`);

      try {
        await sock.sendMessage(
          remoteJid,
          {
            text:
              deliveryMode === 'status'
                ? '⏳ Processing HD media for direct Status upload...'
                : '⏳ Optimizing your media for HD Status...',
          },
          { quoted: msg }
        );

        const originalSize = await downloadMediaToDisk(sock, targetMsgForDownload, inputPath);

        const qualityNote = mediaDesc.isDocument
          ? ''
          : '💡 Tip: Send media as a Document (📎) or use the Web Studio for maximum uncompressed source quality.';

        const result = await jobQueue.enqueue(
          {
            id: jobId,
            source: 'whatsapp',
            fileName: mediaDesc.fileName,
            mediaType: mediaDesc.mediaType,
            preset: '1080p',
            deliveryMode,
            caption: captionOverride ?? mediaDesc.caption,
            originalSize,
          },
          (job, report) =>
            executeMediaPipeline({
              job,
              report,
              inputPath,
              workDir,
              mediaType: mediaDesc.mediaType,
              preset: '1080p',
              deliveryMode,
              caption: captionOverride ?? mediaDesc.caption,
              targetJid: remoteJid,
              keepOutputsForDownload: false,
              qualityNote,
              deliverPart: async ({ part, caption: partCaption }) => {
                await whatsappClient.sendMedia({
                  targetJid: remoteJid,
                  filePath: part.path,
                  mediaType: mediaDesc.mediaType,
                  caption: partCaption,
                  deliveryMode,
                });
              },
            })
        );

        if (deliveryMode === 'status') {
          await sock.sendMessage(
            remoteJid,
            { text: `✅ Posted ${result.partCount} HD part${result.partCount > 1 ? 's' : ''} directly to Status.` },
            { quoted: msg }
          );
        }
      } catch (err) {
        logger.error({ err, jobId, remoteJid }, 'Failed to process WhatsApp media message');
        await sock.sendMessage(
          remoteJid,
          { text: `❌ Optimization failed: ${err.message}` },
          { quoted: msg }
        ).catch(() => {});
      } finally {
        await safeCleanup(workDir);
      }
    }
  };
}
