import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

const mockFetchLatestWaWebVersion = vi.fn();
const mockFetchLatestBaileysVersion = vi.fn();
const mockMakeWASocket = vi.fn();
const mockMakeCacheableSignalKeyStore = vi.fn((keys: unknown) => keys);

vi.mock('@whiskeysockets/baileys', () => ({
  makeWASocket: mockMakeWASocket,
  fetchLatestWaWebVersion: mockFetchLatestWaWebVersion,
  fetchLatestBaileysVersion: mockFetchLatestBaileysVersion,
  makeCacheableSignalKeyStore: mockMakeCacheableSignalKeyStore,
  DisconnectReason: {
    loggedOut: 401,
    connectionReplaced: 440,
    restartRequired: 515,
  },
  delay: vi.fn(),
}));

vi.mock('pino', () => ({
  default: vi.fn(() => ({})),
}));

vi.mock('qrcode', () => ({
  toDataURL: vi.fn(async (raw: string) => `data:image/png;base64,MOCK_${raw}`),
}));

vi.mock('../pg-auth', () => ({
  usePgAuthState: vi.fn(async () => ({
    state: { creds: {}, keys: {} },
    saveCreds: vi.fn(),
  })),
}));

import { WhatsAppService } from '../whatsapp.service';

const createMockSocket = () => {
  const ev = new EventEmitter();
  return {
    ev,
    user: { id: '201012345678:1@s.whatsapp.net' },
    end: vi.fn(),
    ws: {
      removeAllListeners: vi.fn(),
      close: vi.fn(),
    },
  };
};

const createService = (envOverrides: Record<string, string> = {}) => {
  const prisma = {
    whatsAppAuthSession: {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    whatsAppMessageLog: {
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    systemSetting: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    notification: {
      findFirst: vi.fn().mockResolvedValue(null),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    user: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  };

  const config = {
    get: vi.fn((key: string, fallback?: string) => {
      if (key in envOverrides) return envOverrides[key];
      if (key === 'WHATSAPP_ENABLED') return 'true';
      if (key === 'NODE_ENV') return 'production';
      return fallback;
    }),
  };

  const banService = {
    loadBanState: vi.fn().mockResolvedValue({ isBanned: false, banReason: null, bannedAt: null }),
    saveBanState: vi.fn().mockResolvedValue(undefined),
    clearBanState: vi.fn().mockResolvedValue(undefined),
    notifyTeachersOfBan: vi.fn().mockResolvedValue(undefined),
  };

  const service = new WhatsAppService(prisma as never, config as never, banService as never);
  return { prisma, config, banService, service };
};

describe('WhatsAppService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchLatestWaWebVersion.mockResolvedValue({
      version: [2, 3000, 1056670190],
      isLatest: true,
    });
    mockFetchLatestBaileysVersion.mockResolvedValue({
      version: [2, 3000, 1043857760],
      isLatest: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses fetchLatestWaWebVersion when isLatest is true and exposes QR Data URL', async () => {
    const sock = createMockSocket();
    mockMakeWASocket.mockReturnValueOnce(sock);

    const { service } = createService();
    await service.onModuleInit();

    expect(mockFetchLatestWaWebVersion).toHaveBeenCalledTimes(1);
    expect(mockFetchLatestBaileysVersion).not.toHaveBeenCalled();
    expect(mockMakeWASocket).toHaveBeenCalledWith(
      expect.objectContaining({
        version: [2, 3000, 1056670190],
      }),
    );

    sock.ev.emit('connection.update', { qr: 'RAW_QR_TOKEN' });
    await new Promise((r) => setTimeout(r, 10));

    expect(service.getStatus()).toMatchObject({
      connected: false,
      status: 'qr',
      qr: 'data:image/png;base64,MOCK_RAW_QR_TOKEN',
      lastError: null,
    });

    service.onModuleDestroy();
  });

  it('falls back to fetchLatestBaileysVersion when fetchLatestWaWebVersion fails', async () => {
    mockFetchLatestWaWebVersion.mockRejectedValueOnce(new Error('Network error'));
    mockFetchLatestBaileysVersion.mockResolvedValueOnce({
      version: [2, 3000, 1055000000],
      isLatest: true,
    });

    const sock = createMockSocket();
    mockMakeWASocket.mockReturnValueOnce(sock);

    const { service } = createService();
    await service.onModuleInit();

    expect(mockFetchLatestWaWebVersion).toHaveBeenCalledTimes(1);
    expect(mockFetchLatestBaileysVersion).toHaveBeenCalledTimes(1);
    expect(mockMakeWASocket).toHaveBeenCalledWith(
      expect.objectContaining({
        version: [2, 3000, 1055000000],
      }),
    );

    service.onModuleDestroy();
  });

  it('clears stale qrCode and records lastError when connection closes (e.g. 405)', async () => {
    const sock = createMockSocket();
    mockMakeWASocket.mockReturnValueOnce(sock);

    const { service } = createService();
    await service.onModuleInit();

    sock.ev.emit('connection.update', { qr: 'OLD_QR' });
    await new Promise((r) => setTimeout(r, 10));
    expect(service.getStatus().status).toBe('qr');
    expect(service.getStatus().qr).toBeTruthy();

    sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error: {
          message: 'Connection Failure',
          output: { statusCode: 405 },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(service.getStatus()).toMatchObject({
      connected: false,
      status: 'close',
      qr: null,
      lastError: 'code=405 (Connection Failure)',
    });

    service.onModuleDestroy();
  });

  it('resets auth session and ban state on resetSession() and re-initializes socket', async () => {
    vi.useFakeTimers();
    const sock1 = createMockSocket();
    const sock2 = createMockSocket();
    mockMakeWASocket.mockReturnValueOnce(sock1).mockReturnValueOnce(sock2);

    const { prisma, banService, service } = createService();
    await service.onModuleInit();

    const result = await service.resetSession();
    expect(result.success).toBe(true);
    expect(prisma.whatsAppAuthSession.deleteMany).toHaveBeenCalledTimes(1);
    expect(banService.clearBanState).toHaveBeenCalledTimes(1);
    expect(service.getStatus().status).toBe('connecting');
    expect(service.getStatus().qr).toBeNull();

    await vi.advanceTimersByTimeAsync(300);
    expect(mockMakeWASocket).toHaveBeenCalledTimes(2);

    // Late events from sock1 must be ignored after epoch bump
    sock1.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { message: 'Stale socket', output: { statusCode: 500 } } },
    });
    expect(service.getStatus().status).toBe('connecting');

    service.onModuleDestroy();
  });

  it('persists ban state and clears QR when server returns 403 Forbidden', async () => {
    const sock = createMockSocket();
    mockMakeWASocket.mockReturnValueOnce(sock);

    const { banService, service } = createService();
    await service.onModuleInit();

    sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error: {
          message: 'Forbidden',
          output: { statusCode: 403 },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(banService.saveBanState).toHaveBeenCalledTimes(1);
    expect(service.getStatus()).toMatchObject({
      connected: false,
      status: 'banned',
      isBanned: true,
      qr: null,
    });

    service.onModuleDestroy();
  });
});
