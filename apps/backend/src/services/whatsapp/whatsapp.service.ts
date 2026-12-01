import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../core/database/prisma.service';
import { WhatsAppStatus } from '@prisma/client';
import { usePgAuthState } from './pg-auth';
import * as QRCode from 'qrcode';
import { WhatsAppBanService } from './whatsapp-ban.service';
import { normalizePhoneToJid, randomBetween, sleep } from './whatsapp-sender.helper';
import { redactCredentialMessageBody } from '../../modules/whatsapp/services/whatsapp-credential-redactor.util';

export type ConnectionStatus = 'connecting' | 'open' | 'close' | 'qr' | 'banned';

export type ProtectedSendOutcome = 'sent' | 'not_registered' | 'not_connected' | 'error';

export interface ProtectedSendResult {
  outcome: ProtectedSendOutcome;
  providerMessageId?: string;
  failureReason?: string;
}

/**
 * WhatsAppService — manages the Baileys WA socket lifecycle with anti-ban hardening.
 */
@Injectable()
export class WhatsAppService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsAppService.name);

  private socket: unknown = null;
  private qrCode: string | null = null;
  private connectionStatus: ConnectionStatus = 'connecting';
  private connectedNumber: string | null = null;
  private lastError: string | null = null;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private socketEpoch = 0;
  private consecutiveFailures = 0;
  private isDestroyed = false;

  // Ban tracking
  private isBanned = false;
  private banReason: string | null = null;
  private bannedAt: Date | null = null;

  private readonly banService: WhatsAppBanService;

  // Baileys ESM dynamic import cache
  private baileys: {
    makeWASocket: (opts: unknown) => unknown;
    DisconnectReason: Record<string, unknown>;
    fetchLatestBaileysVersion: () => Promise<{ version: [number, number, number]; isLatest: boolean; error?: unknown }>;
    fetchLatestWaWebVersion: () => Promise<{ version: [number, number, number]; isLatest: boolean; error?: unknown }>;
    makeCacheableSignalKeyStore: (keys: unknown, logger: unknown) => unknown;
    delay: (ms: number) => Promise<void>;
  } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Optional() banService?: WhatsAppBanService,
  ) {
    this.banService = banService ?? new WhatsAppBanService(prisma);
  }

  async onModuleInit() {
    const enabled = this.config.get<string>('WHATSAPP_ENABLED', 'true');
    const isDev = this.config.get<string>('NODE_ENV') === 'development';
    const enableLocal = this.config.get<string>('ENABLE_LOCAL_WHATSAPP') === 'true';

    if (enabled === 'false' || (isDev && !enableLocal)) {
      this.logger.warn(
        'WhatsApp socket integration disabled in local development to preserve production session. (Set ENABLE_LOCAL_WHATSAPP=true to enable locally)',
      );
      return;
    }

    const workerId = process.env.WORKER_ID;
    if (workerId && workerId !== '1') {
      this.logger.log(`Skipping WhatsApp socket init on non-primary Worker ${workerId}`);
      return;
    }

    const persisted = await this.banService.loadBanState();
    if (persisted.isBanned) {
      this.isBanned = true;
      this.banReason = persisted.banReason;
      this.bannedAt = persisted.bannedAt;
      this.connectionStatus = 'banned';
      return;
    }
    await this.initSocket();
  }

  onModuleDestroy() {
    this.isDestroyed = true;
    this.socketEpoch++;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.closeSocket();
  }

  // ─── Public API ────────────────────────────────────────────────────────────

  getStatus(): {
    connected: boolean;
    status: ConnectionStatus;
    qr?: string | null;
    connectedNumber?: string | null;
    isBanned: boolean;
    banReason?: string | null;
    bannedAt?: Date | null;
    lastError?: string | null;
  } {
    return {
      connected: this.connectionStatus === 'open',
      status: this.isBanned ? 'banned' : this.connectionStatus,
      qr: this.qrCode,
      connectedNumber: this.connectedNumber,
      isBanned: this.isBanned,
      banReason: this.banReason,
      bannedAt: this.bannedAt,
      lastError: this.lastError,
    };
  }

  async resetSession(): Promise<{ success: boolean; message: string }> {
    this.logger.warn('🔄 Manually resetting WhatsApp session & clearing credentials for new number pairing...');
    this.socketEpoch++;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    this.closeSocket();
    await this.clearAuthSession();
    await this.banService.clearBanState();

    this.isBanned = false;
    this.banReason = null;
    this.bannedAt = null;
    this.lastError = null;
    this.consecutiveFailures = 0;
    this.connectionStatus = 'connecting';
    this.qrCode = null;
    this.connectedNumber = null;

    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      if (!this.isDestroyed) {
        void this.initSocket();
      }
    }, 250);

    return {
      success: true,
      message: 'تمت إعادة ضبط جلسة الواتساب ومسح بيانات الاعتماد بنجاح. جاري توليد كود QR جديد للربط.',
    };
  }

  async sendMessage(phone: string, text: string): Promise<boolean> {
    if (this.connectionStatus !== 'open' || !this.socket) {
      this.logger.warn(
        `WhatsApp not connected (status=${this.connectionStatus}). Cannot send to ${phone}`,
      );
      return false;
    }

    try {
      const jid = this.normalizePhoneToJid(phone);
      const sock = this.socket as {
        sendMessage: (jid: string, content: unknown) => Promise<unknown>;
      };
      await sock.sendMessage(jid, { text });
      this.logger.log(`✅ WhatsApp message sent to ${jid}`);
      return true;
    } catch (error) {
      this.logger.error(`❌ Failed to send WhatsApp message to ${phone}`, error);
      return false;
    }
  }

  async sendTextMessage(phone: string, text: string): Promise<boolean> {
    return this.sendMessage(phone, text);
  }

  async sendProtectedMessage(phone: string, text: string): Promise<ProtectedSendOutcome> {
    return (await this.sendTrackedProtectedMessage(phone, text)).outcome;
  }

  async sendTrackedProtectedMessage(phone: string, text: string): Promise<ProtectedSendResult> {
    if (this.connectionStatus !== 'open' || !this.socket) {
      this.logger.warn(
        `WhatsApp not connected (status=${this.connectionStatus}). Cannot send to ${phone}`,
      );
      return { outcome: 'not_connected', failureReason: 'WhatsApp socket is not connected' };
    }

    const jid = this.normalizePhoneToJid(phone);
    const sock = this.socket as {
      onWhatsApp?: (jid: string) => Promise<Array<{ exists: boolean; jid: string }>>;
      presenceSubscribe?: (jid: string) => Promise<void>;
      sendPresenceUpdate?: (type: string, jid: string) => Promise<void>;
      sendMessage: (jid: string, content: unknown) => Promise<unknown>;
    };

    try {
      try {
        if (typeof sock.onWhatsApp === 'function') {
          const results = await sock.onWhatsApp(jid);
          if (Array.isArray(results) && results.length > 0 && results[0]?.exists === false) {
            this.logger.warn(`[AntiBan] Number ${phone} is NOT registered on WhatsApp — skipping`);
            return { outcome: 'not_registered' };
          }
        }
      } catch (err: any) {
        this.logger.debug(`onWhatsApp check skipped: ${err?.message}`);
      }

      await sock.presenceSubscribe?.(jid).catch(() => undefined);
      await sock.sendPresenceUpdate?.('composing', jid).catch(() => undefined);

      const typingDelay = this.randomBetween(1_000, 2_500);
      await this.sleep(typingDelay);
      await sock.sendPresenceUpdate?.('paused', jid).catch(() => undefined);

      const response = await sock.sendMessage(jid, { text });
      const providerMessageId = (response as { key?: { id?: string } } | undefined)?.key?.id;
      this.logger.log(
        `✅ [AntiBan] Protected message sent successfully to ${jid} (providerId: ${providerMessageId})`,
      );
      return { outcome: 'sent', providerMessageId };
    } catch (error) {
      const failureReason = error instanceof Error ? error.message : 'Unknown WhatsApp gateway error';
      this.logger.error(`❌ Failed to send protected WhatsApp message to ${phone}`, error);

      const lower = failureReason.toLowerCase();
      if (lower.includes('banned') || lower.includes('403') || lower.includes('blocked')) {
        void this.handleBanDetected(`فشل إرسال الرسالة بسبب حظر الرقم: ${failureReason}`);
      }

      return { outcome: 'error', failureReason };
    }
  }

  // ─── Internal Socket Lifecycle ─────────────────────────────────────────────

  private async resolveWhatsAppVersion(): Promise<[number, number, number] | undefined> {
    const { fetchLatestWaWebVersion, fetchLatestBaileysVersion } = this.baileys!;

    let waWebResult: { version: [number, number, number]; isLatest: boolean; error?: unknown } | null = null;
    if (typeof fetchLatestWaWebVersion === 'function') {
      try {
        waWebResult = await fetchLatestWaWebVersion();
        if (waWebResult?.isLatest && Array.isArray(waWebResult.version)) {
          this.logger.log(`Using live WA Web version: ${waWebResult.version.join('.')}`);
          return waWebResult.version;
        }
      } catch (err) {
        this.logger.warn('fetchLatestWaWebVersion failed; falling back to fetchLatestBaileysVersion', err);
      }
    }

    if (typeof fetchLatestBaileysVersion === 'function') {
      try {
        const baileysResult = await fetchLatestBaileysVersion();
        const candidates = [waWebResult?.version, baileysResult?.version].filter(
          (v): v is [number, number, number] => Array.isArray(v) && v.length === 3,
        );
        if (candidates.length > 0) {
          candidates.sort((a, b) => (b[0] - a[0]) || (b[1] - a[1]) || (b[2] - a[2]));
          this.logger.log(
            `Using fallback WA version: ${candidates[0].join('.')} (baileysLatest=${baileysResult?.isLatest ?? false})`,
          );
          return candidates[0];
        }
      } catch (err) {
        this.logger.warn('fetchLatestBaileysVersion failed; using Baileys built-in version', err);
      }
    }

    return waWebResult?.version;
  }

  private scheduleReconnect(delayMs: number) {
    if (this.isDestroyed) return;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
    }
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      if (!this.isDestroyed) {
        void this.initSocket();
      }
    }, delayMs);
  }

  private async initSocket() {
    const epoch = ++this.socketEpoch;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.closeSocket();

    if (!this.isBanned) {
      this.connectionStatus = 'connecting';
    }

    try {
      if (!this.baileys) {
        this.baileys = (await import('@whiskeysockets/baileys')) as unknown as typeof this.baileys;
      }
      if (this.isDestroyed || epoch !== this.socketEpoch) return;

      const { makeWASocket, makeCacheableSignalKeyStore } = this.baileys!;
      const version = await this.resolveWhatsAppVersion();
      if (this.isDestroyed || epoch !== this.socketEpoch) return;

      const { state, saveCreds } = await usePgAuthState(this.prisma);
      if (this.isDestroyed || epoch !== this.socketEpoch) return;

      const P = await import('pino');
      if (this.isDestroyed || epoch !== this.socketEpoch) return;
      const baileysLogger = P.default({ level: 'silent' });

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
        },
        printQRInTerminal: false,
        logger: baileysLogger,
        browser: ['El-Awal Platform', 'Chrome', '120.0.0'],
        generateHighQualityLinkPreview: false,
        connectTimeoutMs: 60_000,
        keepAliveIntervalMs: 10_000,
      }) as any;

      this.socket = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('messages.update', (updates: unknown) => {
        void this.recordDeliveryReceipts(updates);
      });

      sock.ev.on('connection.update', async (update: unknown) => {
        if (this.isDestroyed || epoch !== this.socketEpoch) return;

        const { connection, lastDisconnect, qr } = update as {
          connection?: string;
          lastDisconnect?: {
            error?: {
              output?: { statusCode?: number; payload?: { message?: string } };
              message?: string;
              data?: { reason?: string };
            };
          };
          qr?: string;
        };

        if (qr) {
          this.consecutiveFailures = 0;
          this.lastError = null;
          this.connectionStatus = 'qr';
          try {
            const qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 8 });
            if (this.isDestroyed || epoch !== this.socketEpoch) return;
            this.qrCode = qrDataUrl;
            this.logger.log('📱 New WhatsApp QR code generated as Data URL. Scan to pair.');
          } catch (qrErr) {
            if (this.isDestroyed || epoch !== this.socketEpoch) return;
            this.logger.error('Failed to convert QR to Data URL, fallback to raw string', qrErr);
            this.qrCode = qr;
          }
        }

        if (connection === 'open') {
          this.consecutiveFailures = 0;
          this.lastError = null;
          this.connectionStatus = 'open';
          this.qrCode = null;
          this.isBanned = false;
          this.banReason = null;
          this.bannedAt = null;
          await this.banService.clearBanState();

          const user = (sock as any)?.user;
          this.connectedNumber = user?.id ? user.id.split(':')[0].replace(/[^0-9]/g, '') : 'Active';
          this.logger.log(`✅ WhatsApp connected and ready (Number: ${this.connectedNumber})`);
        }

        if (connection === 'close') {
          this.closeSocket();
          this.qrCode = null;
          this.connectedNumber = null;

          const err = lastDisconnect?.error as any;
          const statusCode = err?.output?.statusCode;
          const errorMessage = String(err?.message || '').toLowerCase();
          const errorPayloadMsg = String(err?.output?.payload?.message || '').toLowerCase();
          const errorReason = String(err?.data?.reason || '').toLowerCase();

          const isBanned =
            statusCode === 403 ||
            errorMessage.includes('banned') ||
            errorMessage.includes('blocked') ||
            errorMessage.includes('account was banned') ||
            errorPayloadMsg.includes('banned') ||
            errorPayloadMsg.includes('forbidden') ||
            errorReason.includes('banned');

          if (isBanned) {
            const reasonText = statusCode === 403
              ? 'تم حظر رقم الهاتف من قِبل سيرفرات واتساب (كود 403 Forbidden)'
              : `تم اكتشاف حظر الحساب: ${err?.message || 'تم الإبلاغ عن الرقم'}`;
            this.logger.error(`🚨 [WhatsAppService] WhatsApp number is BANNED! (${reasonText})`);
            await this.handleBanDetected(reasonText);
            return;
          }

          this.connectionStatus = 'close';
          this.lastError = statusCode
            ? `code=${statusCode}${err?.message ? ` (${err.message})` : ''}`
            : (err?.message || 'Connection closed');

          const { DisconnectReason: DR } = (this.baileys || {}) as { DisconnectReason?: Record<string, unknown> };
          const isLoggedOut =
            (DR && statusCode === (DR.loggedOut as number)) ||
            statusCode === 401;
          const isConnectionReplaced =
            (DR && statusCode === (DR.connectionReplaced as number)) ||
            statusCode === 440;
          const isRestartRequired =
            (DR && statusCode === (DR.restartRequired as number)) ||
            statusCode === 515;

          if (isLoggedOut) {
            this.consecutiveFailures = 0;
            this.logger.warn(`🔐 WhatsApp session logged out from mobile (code=${statusCode}). Clearing PG auth and generating fresh QR...`);
            await this.clearAuthSession();
            this.scheduleReconnect(2_000);
          } else if (isRestartRequired) {
            this.consecutiveFailures = 0;
            this.logger.log(`🔁 WhatsApp requested stream restart (code=${statusCode}). Reconnecting in 1s...`);
            this.scheduleReconnect(1_000);
          } else if (isConnectionReplaced) {
            this.logger.warn(`⚠️ WhatsApp connection replaced by another instance/device (code=${statusCode}). Backing off reconnect for 30s without clearing auth keys.`);
            this.scheduleReconnect(30_000);
          } else {
            this.consecutiveFailures++;
            const backoffMs = Math.min(30_000, 5_000 * Math.pow(2, Math.min(this.consecutiveFailures - 1, 3)));
            this.logger.warn(
              `🔄 WhatsApp disconnected (${this.lastError}). Reconnecting in ${backoffMs / 1000}s...`,
            );
            this.scheduleReconnect(backoffMs);
          }
        }
      });
    } catch (error) {
      if (this.isDestroyed || epoch !== this.socketEpoch) return;
      this.logger.error('Failed to initialize WhatsApp socket', error);
      this.closeSocket();
      this.qrCode = null;
      this.connectionStatus = 'close';
      this.lastError = error instanceof Error ? error.message : 'Socket initialization failed';
      this.consecutiveFailures++;
      this.scheduleReconnect(10_000);
    }
  }

  private closeSocket() {
    try {
      const sock = this.socket as any;
      if (sock?.ev) sock.ev.removeAllListeners();
      if (sock?.ws && typeof sock.ws.removeAllListeners === 'function') sock.ws.removeAllListeners();
      if (typeof sock?.end === 'function') {
        sock.end(undefined);
      } else if (sock?.ws && typeof sock.ws.close === 'function') {
        sock.ws.close();
      }
    } catch {
      // ignore
    }
    this.socket = null;
  }

  private async recordDeliveryReceipts(updates: unknown): Promise<void> {
    if (!Array.isArray(updates)) return;

    const messageIdsToUpdate: string[] = [];
    for (const entry of updates) {
      const receipt = entry as { key?: { id?: string; fromMe?: boolean }; update?: { status?: number } };
      const messageId = receipt.key?.id;
      if (receipt.key?.fromMe && messageId && (receipt.update?.status ?? 0) >= 3) {
        messageIdsToUpdate.push(messageId);
      }
    }

    if (messageIdsToUpdate.length > 0) {
      try {
        const logs = await this.prisma.whatsAppMessageLog.findMany({
          where: {
            providerMessageId: { in: messageIdsToUpdate },
            status: WhatsAppStatus.SENT,
          },
        });
        if (logs && logs.length > 0) {
          for (const log of logs) {
            const redactedBody = redactCredentialMessageBody(log.messageBody);
            await this.prisma.whatsAppMessageLog.update({
              where: { id: log.id },
              data: {
                status: WhatsAppStatus.DELIVERED,
                deliveredAt: new Date(),
                messageBody: redactedBody,
              },
            });
          }
        } else {
          await this.prisma.whatsAppMessageLog.updateMany({
            where: {
              providerMessageId: { in: messageIdsToUpdate },
              status: WhatsAppStatus.SENT,
            },
            data: { status: WhatsAppStatus.DELIVERED, deliveredAt: new Date() },
          });
        }
      } catch (error) {
        this.logger.warn(`Failed to record WhatsApp delivery receipts batch`, error);
      }
    }
  }

  private async clearAuthSession() {
    try {
      await this.prisma.whatsAppAuthSession.deleteMany();
      this.logger.log('🗑️ WhatsApp auth session cleared from PostgreSQL');
    } catch (error) {
      this.logger.error('Failed to clear WhatsApp auth session', error);
    }
  }

  async handleBanDetected(reason: string) {
    this.isBanned = true;
    this.banReason = reason;
    this.bannedAt = new Date();
    this.qrCode = null;
    this.lastError = reason;
    this.connectionStatus = 'banned';

    await this.banService.saveBanState(this.banReason, this.bannedAt);
    await this.banService.notifyTeachersOfBan(this.connectedNumber, this.banReason, this.bannedAt);
  }

  // --- Helper wrappers ---
  normalizePhoneToJid(phone: string): string {
    return normalizePhoneToJid(phone);
  }

  randomBetween(min: number, max: number): number {
    return randomBetween(min, max);
  }

  private sleep(ms: number): Promise<void> {
    return sleep(ms);
  }
}
