import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { DatabaseService } from './services/database';
import { ModbusService } from './services/modbus';
import { MqttSubscriberService } from './services/mqttSubscriber';
import { MqttPublisherService } from './services/mqttPublisher';
import { MqttBrokerService } from './services/mqttBroker';
import { HttpClientService } from './services/httpClient';
import { DataMapperService } from './services/dataMapper';
import { AuthService } from './services/auth';
import { SparingService } from './services/sparingService';
import { TmatService } from './services/tmatService';
import { EmailNotificationService } from './services/emailNotificationService';
import { WhatsAppNotificationService } from './services/whatsappNotificationService';
import { ThresholdPublishService } from './services/thresholdPublish';
import { getSystemInfo } from './services/systemInfo';
import { setupConsoleLogging, getLogger } from './services/logger';
import { getStoredSession, setStoredSession, clearStoredSession } from './services/sessionStore';
import { runScheduledDataRetention } from './services/dataRetentionScheduler';

// Initialize logger early to capture all logs
setupConsoleLogging();
const logger = getLogger();

// Log startup
logger.info('═══════════════════════════════════════════════════════════');
logger.info('Application starting...');
logger.info(`Log directory: ${logger.getLogDirectory()}`);
logger.info(`Current log file: ${logger.getCurrentLogFile()}`);
logger.info('═══════════════════════════════════════════════════════════');

// Global error handlers to prevent crashes
process.on('uncaughtException', (error) => {
  logger.error('Uncaught Exception:', error);
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtExceptionMonitor', (error) => {
  logger.error('Uncaught Exception Monitor:', error);
});

let mainWindow: BrowserWindow | null = null;

// Services
let dbService: DatabaseService;
let authService: AuthService;
let modbusService: ModbusService;
let mqttSubscriberService: MqttSubscriberService;
let mqttPublisherService: MqttPublisherService;
let mqttBrokerService: MqttBrokerService;
let httpClientService: HttpClientService;
let dataMapperService: DataMapperService;
let sparingService: SparingService;
let tmatService: TmatService;
let emailNotificationService: EmailNotificationService;
let whatsappNotificationService: WhatsAppNotificationService;
let thresholdPublishService: ThresholdPublishService;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:3000');
    mainWindow.webContents.openDevTools();
  } else {
    // In production, loadFile should work correctly with relative paths
    const indexPath = path.join(__dirname, '../dist/index.html');
    mainWindow.loadFile(indexPath);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

async function initializeServices() {
  const dbPath = path.join(app.getPath('userData'), 'scada.db');
  
  dbService = new DatabaseService(dbPath);
  await dbService.initialize();

  authService = new AuthService(dbService);
  modbusService = new ModbusService(dbService);
  mqttSubscriberService = new MqttSubscriberService(dbService);
  mqttPublisherService = new MqttPublisherService(dbService);
  mqttBrokerService = new MqttBrokerService();
  httpClientService = new HttpClientService(dbService);
  dataMapperService = new DataMapperService(dbService);
  sparingService = new SparingService(dbService);
  tmatService = new TmatService(dbService);
  emailNotificationService = new EmailNotificationService(dbService, () => getLogger().getCurrentLogFile());
  whatsappNotificationService = new WhatsAppNotificationService(dbService);
  sparingService.setSendLoggedCallback((info) => {
    void emailNotificationService.onSparingSendLogged(info);
    void whatsappNotificationService.notifySparingResponse(info);
  });
  thresholdPublishService = new ThresholdPublishService(dbService, httpClientService, () => [
    ...modbusService.getConnectionStatus(),
    ...mqttSubscriberService.getConnectionStatus(),
  ]);
  thresholdPublishService.setOnTriggered((rule, trigger) =>
    whatsappNotificationService.notifyThresholdAlert(rule, trigger)
  );
  thresholdPublishService.startPeriodicCheck();

  // Start SPARING scheduler if enabled
  const sparingConfig = sparingService.getSparingConfig();
  if (sparingConfig && sparingConfig.enabled) {
    sparingService.startHourlyScheduler();
    logger.info('SPARING scheduler started');
  }

  const tmatConfig = tmatService.getTmatConfig();
  if (tmatConfig?.enabled) {
    tmatService.startScheduler();
    logger.info('TMAT scheduler started');
  }

  // Start MQTT Publisher health check (every 5 minutes)
  setInterval(async () => {
    try {
      const publishers = await dbService.getPublishers();
      for (const publisher of publishers) {
        if (publisher.enabled && publisher.type === 'mqtt') {
          await mqttPublisherService.ensureConnectionHealth(publisher.id);
        }
      }
    } catch (error: any) {
      logger.error('MQTT Publisher health check failed:', error?.message ?? error);
    }
  }, 5 * 60 * 1000); // 5 minutes

  setInterval(() => {
    try {
      emailNotificationService.tickScheduled();
    } catch (e: any) {
      logger.error('Email schedule tick failed:', e?.message);
    }
  }, 60 * 1000);

  setInterval(() => {
    try {
      whatsappNotificationService.tickDiskHealth();
    } catch (e: any) {
      logger.error('WhatsApp disk health tick failed:', e?.message);
    }
  }, 15 * 60 * 1000);
  setInterval(() => {
    try {
      whatsappNotificationService.tickConnectivity();
    } catch (e: any) {
      logger.error('WhatsApp connectivity tick failed:', e?.message);
    }
  }, 30 * 1000);
  setTimeout(() => {
    try {
      whatsappNotificationService.tickDiskHealth();
      whatsappNotificationService.tickConnectivity();
    } catch {
      /* ignore */
    }
  }, 30_000);

  void runScheduledDataRetention(dbService);
  setInterval(() => {
    void runScheduledDataRetention(dbService);
  }, 6 * 60 * 60 * 1000);

  // Wire up data flow
  modbusService.on('data', (data: any) => {
    dataMapperService.mapModbusData(data);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('modbus:data', data);
    }
  });

  mqttSubscriberService.on('data', (data: any) => {
    logger.info('MQTT Subscriber received data:', { deviceId: data.deviceId, topic: data.topic, data: data.data });
    dataMapperService.mapMqttData(data);
    // Forward to renderer for log terminal
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('mqtt:data', data);
    }
  });

  mqttBrokerService.on('data', (data: any) => {
    logger.info('Broker data received, forwarding to mapper:', data);
    dataMapperService.mapMqttData(data);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('mqtt:data', data);
    }
  });

  mqttPublisherService.on('log', (logData: any) => {
    logger.info('MQTT Publisher log:', logData);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('publisher:log', logData);
    }
  });

  httpClientService.on('log', (logData: any) => {
    logger.info('HTTP Publisher log:', logData);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('publisher:log', logData);
    }
  });

  dataMapperService.on('dataStored', (data: any) => {
    logger.info('[PUBLISHER EVENT] Data stored:', data.mappingId, data.mappingName, data.value, new Date(data.timestamp).toISOString());

    const mqttPublishers = dbService
      .getPublishers()
      .filter((p: any) => p.enabled && p.type === 'mqtt' && !p.scheduledEnabled);
    logger.info('[PUBLISHER] MQTT publishers:', mqttPublishers.length);
    mqttPublishers.forEach((pub: any) => {
      if (pub) {
        mqttPublisherService.publish(pub.id, data).catch((err: any) => {
          logger.error('[PUBLISHER] Failed MQTT publish:', pub.name, err?.message);
        });
      }
    });

    const httpPublishers = dbService
      .getPublishers()
      .filter((p: any) => p.enabled && p.type === 'http' && !p.scheduledEnabled);
    logger.info('[PUBLISHER] HTTP publishers:', httpPublishers.length);
    httpPublishers.forEach((pub: any) => {
      if (pub) {
        httpClientService.publish(pub.id, data).catch((err: any) => {
          logger.error('[PUBLISHER] Failed HTTP publish:', pub.name, err?.message);
        });
      }
    });
  });

  dataMapperService.on('dataMapped', (data: any) => {
    // Always refresh publisher template caches so Store History OFF mappings (e.g. klhk /
    // SPARING response raw) appear in custom batch payloads on the next datetime tick.
    mqttPublisherService.cacheRealtimeData(data);
    httpClientService.cacheRealtimeData(data);
    thresholdPublishService.onMappedData(data);
  });

  thresholdPublishService.on('log', (logData: any) => {
    logger.info('Threshold publish log:', logData);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('publisher:log', logData);
    }
  });

  const autoStartPublishers = dbService
    .getPublishers()
    .filter((p: any) => p.enabled && p.autoStart);
  logger.info('Auto-starting publishers:', autoStartPublishers.length);
  for (const pub of autoStartPublishers) {
    try {
      if (pub.type === 'mqtt') {
        await mqttPublisherService.start(pub.id);
        logger.info('Auto-started MQTT publisher:', pub.name);
      } else {
        await httpClientService.start(pub.id);
        logger.info('Auto-started HTTP publisher:', pub.name);
      }
    } catch (error: any) {
      logger.error('Failed to auto-start publisher', pub.name, error?.message);
    }
  }

  const autoModbusDevices = dbService.getModbusDevices().filter((device) => device.enabled && device.autoStart);
  if (autoModbusDevices.length > 0) {
    logger.info('Auto-starting Modbus devices:', autoModbusDevices.length);
    for (const device of autoModbusDevices) {
      try {
        await modbusService.connect(device.id);
        logger.info('Auto-started Modbus device:', device.name);
      } catch (error: any) {
        logger.error('Failed to auto-start Modbus device', device.name, error?.message);
      }
    }
  }

  const autoMqttDevices = dbService.getMqttDevices().filter((device) => device.enabled && device.autoStart);
  if (autoMqttDevices.length > 0) {
    logger.info('Auto-starting MQTT subscriber devices:', autoMqttDevices.length);
    for (const device of autoMqttDevices) {
      try {
        await mqttSubscriberService.connect(device.id);
        logger.info('Auto-started MQTT device:', device.name);
      } catch (error: any) {
        logger.error('Failed to auto-start MQTT device', device.name, error?.message);
      }
    }
  }

  const brokerConfig = dbService.getMqttBrokerConfig();
  if (brokerConfig?.autoStart) {
    try {
      logger.info('Auto-starting MQTT broker...');
      await mqttBrokerService.start(brokerConfig);
      logger.info('MQTT broker auto-started successfully');
    } catch (error: any) {
      logger.error('Failed to auto-start MQTT broker:', error?.message);
    }
  }

  setupIpcHandlers();
}

function setupIpcHandlers() {
  // Authentication
  ipcMain.handle('auth:login', async (_, { username, password }) => {
    const result = await authService.login(username, password);
    if (result?.token && result?.user) {
      setStoredSession({
        token: result.token,
        username: result.user.username,
        role: result.user.role as 'admin' | 'viewer' | 'guest',
      });
    }
    return result;
  });

  ipcMain.handle('auth:logout', async (_, { token }) => {
    authService.logout(token);
    clearStoredSession();
  });

  ipcMain.handle('auth:verify', async (_, { token }) => {
    return authService.verifyToken(token);
  });

  ipcMain.handle('auth:changePassword', async (_, { currentPassword, newPassword }) => {
    const s = getStoredSession();
    if (!s?.username) throw new Error('Not authenticated');
    return await authService.changePassword(s.username, currentPassword, newPassword);
  });

  ipcMain.handle('auth:getStoredSession', async () => {
    return getStoredSession();
  });

  ipcMain.handle('users:list', async () => {
    return dbService.getUsers();
  });

  ipcMain.handle('users:create', async (_, user) => {
    return dbService.createUser(user);
  });

  // Modbus Device Management
  ipcMain.handle('modbus:devices:list', async () => {
    return dbService.getModbusDevices();
  });

  ipcMain.handle('modbus:devices:create', async (_, device) => {
    return dbService.createModbusDevice(device);
  });

  ipcMain.handle('modbus:devices:update', async (_, { id, device }) => {
    return dbService.updateModbusDevice(id, device);
  });

  ipcMain.handle('modbus:devices:delete', async (_, id) => {
    await modbusService.disconnect(id);
    return dbService.deleteModbusDevice(id);
  });

  // Modbus Register Management
  ipcMain.handle('modbus:registers:list', async (_, deviceId) => {
    return dbService.getModbusRegisters(deviceId);
  });

  ipcMain.handle('modbus:registers:create', async (_, register) => {
    const created = dbService.createModbusRegister(register);
    const updatedRegisters = dbService.getModbusRegisters(register.deviceId!);
    modbusService.updateDeviceRegisters(register.deviceId!, updatedRegisters);
    return created;
  });

  ipcMain.handle('modbus:registers:update', async (_, { id, register }) => {
    const existing = dbService.getModbusRegisterById(id);
    dbService.updateModbusRegister(id, register);
    const deviceId = register.deviceId || (register as any)?.device_id || existing?.deviceId;
    if (deviceId) {
      const updatedRegisters = dbService.getModbusRegisters(deviceId);
      modbusService.updateDeviceRegisters(deviceId, updatedRegisters);
    }
  });

  ipcMain.handle('modbus:registers:delete', async (_, id) => {
    const existing = dbService.getModbusRegisterById(id);
    dbService.deleteModbusRegister(id);
    if (existing?.deviceId) {
      const updatedRegisters = dbService.getModbusRegisters(existing.deviceId);
      modbusService.updateDeviceRegisters(existing.deviceId, updatedRegisters);
    }
  });

  ipcMain.handle('modbus:connect', async (_, deviceId) => {
    return modbusService.connect(deviceId);
  });

  ipcMain.handle('modbus:disconnect', async (_, deviceId) => {
    return modbusService.disconnect(deviceId);
  });

  ipcMain.handle('modbus:status', async () => {
    return modbusService.getConnectionStatus();
  });

  ipcMain.handle('modbus:write', async (_, payload: { deviceId: string; registerId: string; value: unknown }) => {
    await modbusService.writeMappedRegister(payload.deviceId, payload.registerId, payload.value);
    return { ok: true };
  });

  ipcMain.handle('modbus:listSerialPorts', async () => {
    const { SerialPort } = await import('serialport');
    const ports = await SerialPort.list();
    return ports.map((p: any) => ({ path: p.path, manufacturer: p.manufacturer, serialNumber: p.serialNumber }));
  });

  // MQTT Device Management
  ipcMain.handle('mqtt:devices:list', async () => {
    return dbService.getMqttDevices();
  });

  ipcMain.handle('mqtt:devices:create', async (_, device) => {
    return dbService.createMqttDevice(device);
  });

  ipcMain.handle('mqtt:devices:update', async (_, { id, device }) => {
    return dbService.updateMqttDevice(id, device);
  });

  ipcMain.handle('mqtt:devices:delete', async (_, id) => {
    await mqttSubscriberService.disconnect(id);
    return dbService.deleteMqttDevice(id);
  });

  ipcMain.handle('mqtt:connect', async (_, deviceId) => {
    return mqttSubscriberService.connect(deviceId);
  });

  ipcMain.handle('mqtt:disconnect', async (_, deviceId) => {
    return mqttSubscriberService.disconnect(deviceId);
  });

  ipcMain.handle('mqtt:status', async () => {
    return mqttSubscriberService.getConnectionStatus();
  });

  // MQTT Broker Management
  ipcMain.handle('mqtt:broker:get', async () => {
    return dbService.getMqttBrokerConfig();
  });

  ipcMain.handle('mqtt:broker:save', async (_, config) => {
    const existing = dbService.getMqttBrokerConfig();
    if (existing) {
      dbService.updateMqttBrokerConfig(existing.id, config);
      return { ...existing, ...config };
    } else {
      return dbService.createMqttBrokerConfig(config);
    }
  });

  ipcMain.handle('mqtt:broker:start', async () => {
    try {
      let config = dbService.getMqttBrokerConfig();
      if (!config) {
        // Create default configuration if none exists
        config = dbService.createMqttBrokerConfig({
          name: 'Local MQTT Broker',
          enabled: true,
          port: 11883, // Using 11883 instead of 1883 to avoid Windows port reservation issues
          wsPort: 19001, // Using 19001 instead of 9001 to avoid conflicts
          allowAnonymous: true,
          useTls: false,
          maxConnections: 100,
          retainedMessages: true,
          persistenceEnabled: true,
          logLevel: 'warning',
        });
      } else if (config.port === 1883 || config.port === 9001) {
        // Migrate old port to new port to avoid Windows port reservation issues
        logger.info('Migrating MQTT broker port from 1883 to 11883...');
        dbService.updateMqttBrokerConfig(config.id, {
          port: 11883,
          wsPort: 19001,
        });
        config = dbService.getMqttBrokerConfig()!;
      }
      dbService.getOrCreateLocalBrokerDevice();
      logger.info('Starting MQTT broker...');
      await mqttBrokerService.start(config);
      logger.info('MQTT broker started successfully');
      return { success: true };
    } catch (error: any) {
      logger.error('Error starting MQTT broker:', error?.message ?? error);
      // Forward detailed error to renderer
      throw new Error(error.message || 'Failed to start MQTT broker');
    }
  });

  ipcMain.handle('mqtt:broker:stop', async () => {
    await mqttBrokerService.stop();
    return { success: true };
  });

  ipcMain.handle('mqtt:broker:status', async () => {
    return mqttBrokerService.getStatus();
  });

  ipcMain.handle('mqtt:broker:check-installed', async () => {
    return mqttBrokerService.isMosquittoInstalled();
  });

  ipcMain.handle('mqtt:discovered', async () => {
    return mqttBrokerService.getDiscoveredTopics();
  });

  // Parameter Mapping
  ipcMain.handle('mappings:list', async () => {
    return dbService.getParameterMappings();
  });

  ipcMain.handle('mappings:create', async (_, mapping) => {
    const result = dbService.createParameterMapping(mapping);
    // Reload mappings in the data mapper service
    dataMapperService.reloadMappings();
    return result;
  });

  ipcMain.handle('mappings:update', async (_, { id, mapping }) => {
    dbService.updateParameterMapping(id, mapping);
    // Reload mappings in the data mapper service
    dataMapperService.reloadMappings();
  });

  ipcMain.handle('mappings:delete', async (_, id) => {
    dbService.deleteParameterMapping(id);
    // Reload mappings in the data mapper service
    dataMapperService.reloadMappings();
  });

  // Historical Data
  ipcMain.handle('data:query', async (_, { startTime, endTime, mappingIds }) => {
    return dbService.queryHistoricalData(startTime, endTime, mappingIds);
  });

  ipcMain.handle('data:export', async (_, { startTime, endTime, mappingIds, format }) => {
    return dbService.exportData(startTime, endTime, mappingIds, format);
  });

  ipcMain.handle('data:realtime:subscribe', async (_, mappingIds: string[]) => {
    // Setup real-time data streaming
    dataMapperService.onDataMapped((data: any) => {
      if (mappingIds.length === 0 || mappingIds.includes(data.mappingId)) {
        mainWindow?.webContents.send('data:realtime', data);
      }
    });
  });

  ipcMain.handle('data:storageSummary', async () => {
    const dbPart = dbService.getDataStorageSummary();
    const logs = logger.getLogsStorageSummary();
    return { ...dbPart, logs };
  });

  ipcMain.handle('data:cleanupSettings:get', async () => {
    const lastRaw = dbService.getSystemConfig('data:lastRetentionRunAt');
    const lastN = lastRaw ? parseInt(lastRaw, 10) : 0;
    return {
      retentionDays: parseInt(dbService.getSystemConfig('data:retentionDays') || '0', 10),
      exportRetentionDays: parseInt(dbService.getSystemConfig('data:exportRetentionDays') || '30', 10),
      logRetentionDays: parseInt(dbService.getSystemConfig('data:logRetentionDays') || '14', 10),
      logMaxTotalMb: parseInt(dbService.getSystemConfig('data:logMaxTotalMb') || '2048', 10),
      lowDiskAutoPurge: (dbService.getSystemConfig('data:lowDiskAutoPurge') || '1') === '1',
      lowDiskFreePctThreshold: parseFloat(dbService.getSystemConfig('data:lowDiskFreePctThreshold') || '5'),
      lowDiskEmergencyKeepDays: parseInt(dbService.getSystemConfig('data:lowDiskEmergencyKeepDays') || '14', 10),
      lastRetentionRunAt: Number.isFinite(lastN) && lastN > 0 ? lastN : null,
    };
  });

  ipcMain.handle('data:cleanupSettings:put', async (_, body: any) => {
    const b = body || {};
    if (b.retentionDays !== undefined) {
      const n = Number(b.retentionDays);
      if (!Number.isFinite(n) || n < 0 || n > 36500) throw new Error('Invalid retentionDays');
      dbService.setSystemConfig('data:retentionDays', String(Math.floor(n)));
    }
    if (b.exportRetentionDays !== undefined) {
      const n = Number(b.exportRetentionDays);
      if (!Number.isFinite(n) || n < 0 || n > 3650) throw new Error('Invalid exportRetentionDays');
      dbService.setSystemConfig('data:exportRetentionDays', String(Math.floor(n)));
    }
    if (b.logRetentionDays !== undefined) {
      const n = Number(b.logRetentionDays);
      if (!Number.isFinite(n) || n < 0 || n > 3650) throw new Error('Invalid logRetentionDays');
      dbService.setSystemConfig('data:logRetentionDays', String(Math.floor(n)));
    }
    if (b.logMaxTotalMb !== undefined) {
      const n = Number(b.logMaxTotalMb);
      if (!Number.isFinite(n) || n < 0 || n > 1_000_000) throw new Error('Invalid logMaxTotalMb');
      dbService.setSystemConfig('data:logMaxTotalMb', String(Math.floor(n)));
    }
    if (b.lowDiskAutoPurge !== undefined) {
      dbService.setSystemConfig('data:lowDiskAutoPurge', b.lowDiskAutoPurge ? '1' : '0');
    }
    if (b.lowDiskFreePctThreshold !== undefined) {
      const n = Number(b.lowDiskFreePctThreshold);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error('Invalid lowDiskFreePctThreshold');
      dbService.setSystemConfig('data:lowDiskFreePctThreshold', String(n));
    }
    if (b.lowDiskEmergencyKeepDays !== undefined) {
      const n = Number(b.lowDiskEmergencyKeepDays);
      if (!Number.isFinite(n) || n < 1 || n > 3650) throw new Error('Invalid lowDiskEmergencyKeepDays');
      dbService.setSystemConfig('data:lowDiskEmergencyKeepDays', String(Math.floor(n)));
    }
    return { ok: true };
  });

  ipcMain.handle('data:pruneHistorical', async (_, body: { beforeTimestamp: number; mappingIds?: string[] }) => {
    const ts = Number(body?.beforeTimestamp);
    if (!Number.isFinite(ts)) throw new Error('beforeTimestamp required');
    const ids = Array.isArray(body?.mappingIds)
      ? (body.mappingIds as unknown[]).filter((x) => typeof x === 'string') as string[]
      : undefined;
    return dbService.pruneHistoricalDataBeforeTimestamp(ts, ids?.length ? ids : undefined);
  });

  ipcMain.handle('data:vacuum', async () => {
    dbService.vacuumDatabase();
    return { ok: true };
  });

  ipcMain.handle('data:pruneExports', async (_, { olderThanDays }: { olderThanDays: number }) => {
    const days = Number(olderThanDays);
    if (!Number.isFinite(days) || days < 1) throw new Error('olderThanDays (>=1) required');
    const cutoff = Date.now() - Math.floor(days) * 86_400_000;
    return dbService.pruneExportFilesOlderThan(cutoff);
  });

  ipcMain.handle('data:pruneLogs', async (_, { olderThanDays }: { olderThanDays: number }) => {
    const days = Number(olderThanDays);
    if (!Number.isFinite(days) || days < 1) throw new Error('olderThanDays (>=1) required');
    const cutoff = Date.now() - Math.floor(days) * 86_400_000;
    return logger.deleteRotatedLogFilesOlderThan(cutoff);
  });

  ipcMain.handle('data:retentionRun', async () => {
    void runScheduledDataRetention(dbService);
    return { ok: true, started: true };
  });

  // Publisher Configuration
  ipcMain.handle('publishers:list', async () => {
    return dbService.getPublishers();
  });

  ipcMain.handle('publishers:create', async (_, publisher) => {
    return dbService.createPublisher(publisher);
  });

  ipcMain.handle('publishers:update', async (_, { id, publisher }) => {
    dbService.updatePublisher(id, publisher);
    const updated = dbService.getPublisherById(id);
    if (updated) {
      if (updated.type === 'mqtt') {
        mqttPublisherService.refreshPublisher(updated.id);
      } else if (updated.type === 'http') {
        httpClientService.refreshPublisher(updated.id);
      }
    }
    return updated;
  });

  ipcMain.handle('publishers:delete', async (_, id) => {
    return dbService.deletePublisher(id);
  });

  ipcMain.handle('publishers:toggle', async (_, { id, enabled }) => {
    const publisher = dbService.getPublisherById(id);
    if (!publisher) {
      throw new Error('Publisher not found');
    }

    // Update database first
    dbService.togglePublisher(id, enabled);

    // Then start/stop the service
    if (enabled) {
      if (publisher.type === 'mqtt') {
        await mqttPublisherService.start(id);
      } else {
        await httpClientService.start(id);
      }
    } else {
      if (publisher.type === 'mqtt') {
        await mqttPublisherService.stop(id);
      } else {
        await httpClientService.stop(id);
      }
    }
    
    return dbService.getPublisherById(id);
  });

  // Threshold-triggered HTTP publish rules
  ipcMain.handle('thresholdRules:list', async () => {
    return dbService.getThresholdPublishRules();
  });

  ipcMain.handle('thresholdRules:create', async (_, rule) => {
    const created = dbService.createThresholdPublishRule(rule);
    thresholdPublishService.reloadRules();
    return created;
  });

  ipcMain.handle('thresholdRules:update', async (_, { id, rule }) => {
    dbService.updateThresholdPublishRule(id, rule);
    thresholdPublishService.reloadRules();
    return dbService.getThresholdPublishRuleById(id);
  });

  ipcMain.handle('thresholdRules:delete', async (_, id) => {
    dbService.deleteThresholdPublishRule(id);
    thresholdPublishService.reloadRules();
    return { ok: true };
  });

  ipcMain.handle('thresholdRules:test', async (_, id) => {
    await thresholdPublishService.triggerRuleNow(id);
    return { ok: true };
  });

  // System Configuration
  ipcMain.handle('system:getClientId', async () => {
    return dbService.getClientId();
  });

  ipcMain.handle('system:setClientId', async (_, clientId) => {
    dbService.setClientId(clientId);
    return { success: true };
  });

  ipcMain.handle('system:getTimestampInterval', async () => {
    return dbService.getSystemTimestampInterval();
  });

  ipcMain.handle('system:setTimestampInterval', async (_, seconds: number) => {
    dbService.setSystemTimestampInterval(seconds);
    dataMapperService.setSystemTimestampInterval(seconds);
    return { success: true };
  });

  ipcMain.handle('system:getLocalIp', async () => {
    const os = require('os');
    const interfaces = os.networkInterfaces();
    const addresses: string[] = [];
    
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name] || []) {
        // Skip internal (loopback) and non-IPv4 addresses
        if (iface.family === 'IPv4' && !iface.internal) {
          addresses.push(iface.address);
        }
      }
    }
    
    return addresses.length > 0 ? addresses[0] : 'localhost';
  });

  ipcMain.handle('system:getLogDirectory', async () => {
    return logger.getLogDirectory();
  });

  ipcMain.handle('system:getCurrentLogFile', async () => {
    return logger.getCurrentLogFile();
  });

  ipcMain.handle('system:getSystemInfo', async () => {
    const dataPath = app.getPath('userData');
    return getSystemInfo(dataPath);
  });

  ipcMain.handle('system:getReadOnlyToken', async () => {
    return dbService.getReadOnlyToken();
  });

  ipcMain.handle('system:regenerateReadOnlyToken', async () => {
    return dbService.regenerateReadOnlyToken();
  });

  // ============================================================================
  // SPARING IPC Handlers
  // ============================================================================

  // Configuration
  ipcMain.handle('sparing:getConfig', async () => {
    return sparingService.getSparingConfig();
  });

  ipcMain.handle('sparing:updateConfig', async (_, config) => {
    const updated = sparingService.upsertSparingConfig(config);
    
    // Restart schedulers based on enabled, send_mode, or retry settings changes
    const needsRestart = 
      config.enabled !== undefined || 
      config.sendMode !== undefined || 
      config.retryIntervalMinutes !== undefined;
    
    if (needsRestart) {
      sparingService.stopHourlyScheduler();
      if (updated.enabled) {
        if (updated.sendMode === 'hourly' || updated.sendMode === 'both') {
          sparingService.startHourlyScheduler();
        }
        if (updated.sendMode === '2min' || updated.sendMode === 'both') {
          sparingService.startTwoMinScheduler();
        }
      }
    }
    
    return updated;
  });

  ipcMain.handle('sparing:fetchApiSecret', async () => {
    return await sparingService.fetchApiSecret();
  });

  // Parameter Mappings
  ipcMain.handle('sparing:getMappings', async () => {
    return sparingService.getSparingMappings();
  });

  ipcMain.handle('sparing:upsertMapping', async (_, sparingParam, mappingId) => {
    return sparingService.upsertSparingMapping(sparingParam, mappingId);
  });

  ipcMain.handle('sparing:deleteMapping', async (_, id) => {
    sparingService.deleteSparingMapping(id);
    return { success: true };
  });

  // Logs
  ipcMain.handle('sparing:getLogs', async (_, limit) => {
    return sparingService.getSparingLogs(limit || 50);
  });

  ipcMain.handle('sparing:exportLog', async (_, date?: string) => {
    const log = getLogger();
    const result = log.readSparingLogForExport(date);
    if (date) {
      const single = result as { path: string; content: string; filename: string };
      return { content: single.content, filename: single.filename || `sparing-${date}.jsonl` };
    }
    const files = result as { path: string; content: string; filename: string }[];
    const content = files.filter((f) => f.content).map((f) => f.content).join('');
    return { content, filename: 'sparing-logs-export.jsonl' };
  });

  // Queue Management
  ipcMain.handle('sparing:processQueue', async () => {
    await sparingService.processQueue();
    return { success: true };
  });

  ipcMain.handle('sparing:getQueueItems', async (_, limit) => {
    return sparingService.getQueueItems(limit || 100);
  });

  ipcMain.handle('sparing:retryQueueItem', async (_, id: string) => {
    await sparingService.retryQueueItem(id);
    return { success: true };
  });

  ipcMain.handle('sparing:retryAllPendingAndFailed', async () => {
    return await sparingService.retryAllPendingAndFailed();
  });

  ipcMain.handle('sparing:deleteQueueItem', async (_, id: string) => {
    sparingService.deleteQueueItem(id);
    return { success: true };
  });

  ipcMain.handle('sparing:deletePendingAndFailedQueueItems', async () => {
    return sparingService.deletePendingAndFailedQueueItems();
  });

  // Manual Send (for testing)
  ipcMain.handle('sparing:sendNow', async (_, hourTimestamp) => {
    await sparingService.sendNow(hourTimestamp);
    return { success: true };
  });

  // Status
  ipcMain.handle('sparing:getStatus', async () => {
    const cfg = sparingService.getSparingConfig();
    const queueDepth = sparingService.getQueueDepth?.() ?? 0;
    const nextRuns = sparingService.getNextRunTimes?.() ?? {};
    return {
      enabled: cfg?.enabled ?? false,
      sendMode: cfg?.sendMode ?? 'hourly',
      lastHourlySend: cfg?.lastHourlySend ?? null,
      last2MinSend: (cfg as any)?.last2MinSend ?? null,
      queueDepth,
      nextRuns,
    };
  });

  // ============================================================================
  // TMAT (KLH Monitoring API v1.2) IPC Handlers
  // ============================================================================
  ipcMain.handle('tmat:getConfig', async () => tmatService.getTmatConfig());
  ipcMain.handle('tmat:updateConfig', async (_, config) => {
    const updated = tmatService.upsertTmatConfig(config);
    if (config.enabled !== undefined || config.pushIntervalSeconds !== undefined || config.retryIntervalMinutes !== undefined) {
      tmatService.stopScheduler();
      if (updated.enabled) tmatService.startScheduler();
    }
    return updated;
  });
  ipcMain.handle('tmat:getMappings', async () => tmatService.getTmatMappings());
  ipcMain.handle('tmat:upsertMapping', async (_, tmatParam, mappingId) =>
    tmatService.upsertTmatMapping(tmatParam, mappingId)
  );
  ipcMain.handle('tmat:deleteMapping', async (_, id) => {
    tmatService.deleteTmatMapping(id);
    return { success: true };
  });
  ipcMain.handle('tmat:getLogs', async (_, limit) => tmatService.getTmatLogs(limit || 50));
  ipcMain.handle('tmat:processQueue', async () => {
    await tmatService.processQueue();
    return { success: true };
  });
  ipcMain.handle('tmat:getQueueItems', async (_, limit) => tmatService.getQueueItems(limit || 100));
  ipcMain.handle('tmat:sendNow', async () => {
    await tmatService.sendNow();
    return { success: true };
  });
  ipcMain.handle('tmat:getStatus', async () => tmatService.getStatus());

  ipcMain.handle('emailNotifications:get', async () => emailNotificationService.getSettingsForApi());
  ipcMain.handle('emailNotifications:save', async (_, body) => {
    emailNotificationService.saveSettings(body || {});
    return emailNotificationService.getSettingsForApi();
  });
  ipcMain.handle('emailNotifications:test', async () => emailNotificationService.testEmail());

  ipcMain.handle('whatsappNotifications:get', async () => whatsappNotificationService.getSettingsForApi());
  ipcMain.handle('whatsappNotifications:save', async (_, body) => {
    whatsappNotificationService.saveSettings(body || {});
    return whatsappNotificationService.getSettingsForApi();
  });
  ipcMain.handle('whatsappNotifications:test', async () => whatsappNotificationService.testWhatsApp());

  ipcMain.handle('systemUpdates:status', async () => {
    const { getSystemUpdateStatus } = await import('./services/systemUpdateService');
    return getSystemUpdateStatus({ fetch: false });
  });
  ipcMain.handle('systemUpdates:check', async () => {
    const { getSystemUpdateStatus } = await import('./services/systemUpdateService');
    return getSystemUpdateStatus({ fetch: true });
  });
  ipcMain.handle('systemUpdates:apply', async (_, body) => {
    const { startSystemUpdate } = await import('./services/systemUpdateService');
    return startSystemUpdate({
      branch: body?.branch || 'main',
      skipNative: !!body?.skipNative,
      restartDelaySec: 3,
    });
  });
  ipcMain.handle('systemUpdates:log', async () => {
    const { readUpdateLogTail } = await import('./services/systemUpdateService');
    return readUpdateLogTail(null);
  });
}

app.whenReady().then(async () => {
  await initializeServices();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  // Cleanup services
  modbusService?.cleanup();
  mqttSubscriberService?.cleanup();
  mqttPublisherService?.cleanup();
  httpClientService?.cleanup();
  thresholdPublishService?.cleanup();
  sparingService?.stopHourlyScheduler();
  tmatService?.stopScheduler();
  dbService?.close();
  logger.cleanup();

  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  // Ensure all services are properly closed
  modbusService?.cleanup();
  mqttSubscriberService?.cleanup();
  mqttPublisherService?.cleanup();
  httpClientService?.cleanup();
  thresholdPublishService?.cleanup();
  dbService?.close();
  logger.cleanup();
});

