import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type {
  User,
  ModbusDevice,
  ModbusRegister,
  MqttDevice,
  ParameterMapping,
  Publisher,
  ThresholdPublishRule,
  AdvancedRule,
  AdvancedRuleEvent,
  MqttBrokerConfig,
  HistoricalData,
  BufferItem,
  RealtimeData,
} from '../types';
import { getLogger } from './logger';
import {
  BULKY_SYSTEM_HISTORY_SOURCE_IDS,
  defaultStoreHistoryForMapping,
} from './systemHistoryPolicy';
import { SYSTEM_TELEMETRY_SOURCE_IDS } from './transmissionTelemetry';

/** Disk space for the volume holding the database (Node fs.statfsSync when available). */
export type DataStorageDiskInfo = {
  path: string;
  freeBytes: number;
  totalBytes: number;
  freePercent: number;
};

export type DataStorageSummary = {
  dbPath: string;
  dbMainBytes: number;
  dbWalBytes: number;
  dbShmBytes: number;
  historicalRowCount: number;
  historicalOldestTimestamp: number | null;
  historicalNewestTimestamp: number | null;
  exportDir: string;
  exportTotalBytes: number;
  exportFileCount: number;
  disk: DataStorageDiskInfo | null;
};

export class DatabaseService {
  private db: Database.Database;
  private dbPath: string;
  private exportDir: string;
  private parameterMappingsSchemaChecked = false;

  constructor(dbPath: string, exportDir?: string) {
    this.dbPath = dbPath;
    this.exportDir = exportDir ?? path.join(path.dirname(dbPath), 'exports');
    this.db = new Database(dbPath);
    this.applyConnectionPragmas();
  }

  /** Shared pragmas for every new better-sqlite3 connection. */
  private applyConnectionPragmas(): void {
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = OFF'); // Disable foreign keys to avoid migration issues
    // Wait up to 30s on lock instead of failing immediately when another
    // LT-IDP process (or a long retention prune) briefly holds the DB.
    this.db.pragma('busy_timeout = 30000');
  }

  // Expose database for direct queries (used by SparingService)
  getDb(): Database.Database {
    return this.db;
  }

  async initialize(): Promise<void> {
    try {
      this.createTables();
      await this.createDefaultUser();
    } catch (error: any) {
      if (error.message?.includes('parameter_mappings_old') || error.message?.includes('no such table')) {
        console.log('🔧 Database corruption detected, recreating database...');
        this.recreateDatabase();
        this.createTables();
        await this.createDefaultUser();
        console.log('✅ Database recreated successfully');
      } else {
        throw error;
      }
    }
  }

  recreateDatabase(): void {
    try {
      // Close current connection
      this.db.close();
      // Delete the corrupted database file
      if (fs.existsSync(this.dbPath)) {
        fs.unlinkSync(this.dbPath);
        console.log('✅ Removed corrupted database file');
      }
      // Create new database
      this.db = new Database(this.dbPath);
      this.applyConnectionPragmas();
      console.log('✅ Created new database');
    } catch (error: any) {
      console.error('❌ Error recreating database:', error);
      throw error;
    }
  }

  createTables(): void {
    // Migrate users.role constraint to include 'guest' (SQLite can't ALTER CHECK constraints).
    try {
      const existingUsers = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'")
        .get() as any;
      const sql = existingUsers?.sql || '';
      if (sql && sql.includes('CHECK(role IN') && sql.includes("'admin', 'viewer'") && !sql.includes('guest')) {
        this.db.exec('ALTER TABLE users RENAME TO users_old');
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            username TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('admin', 'viewer', 'guest')),
            created_at INTEGER NOT NULL
          )
        `);
        this.db.exec(
          `INSERT INTO users (id, username, password, role, created_at)
           SELECT id, username, password, role, created_at FROM users_old`
        );
        this.db.exec('DROP TABLE users_old');
      }
    } catch (e: any) {
      // If migration fails, we'll still try to create the tables for fresh DBs.
      console.warn('User role migration (guest) warning:', e?.message || e);
    }

    // Users table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin', 'viewer', 'guest')),
        created_at INTEGER NOT NULL
      )
    `);

    // Modbus devices table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS modbus_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('tcp', 'rtu')),
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_start INTEGER NOT NULL DEFAULT 0,
        host TEXT,
        port INTEGER,
        serial_port TEXT,
        baud_rate INTEGER,
        data_bits INTEGER,
        stop_bits INTEGER,
        parity TEXT,
        slave_id INTEGER NOT NULL,
        poll_interval INTEGER NOT NULL,
        record_interval INTEGER NOT NULL DEFAULT 5000,
        timeout INTEGER NOT NULL,
        retry_attempts INTEGER NOT NULL DEFAULT 3,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // Add record_interval column to existing tables if it doesn't exist
    try {
      this.db.exec(`ALTER TABLE modbus_devices ADD COLUMN record_interval INTEGER DEFAULT 5000`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE modbus_devices ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    // Add parameter_id column to parameter_mappings table
    try {
      this.db.exec(`ALTER TABLE parameter_mappings ADD COLUMN parameter_id TEXT`);
      console.log('Added parameter_id column to parameter_mappings table');
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    // Add unique index for parameter_id
    try {
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_parameter_id ON parameter_mappings(parameter_id) WHERE parameter_id IS NOT NULL`);
      console.log('Created unique index for parameter_id');
    } catch (error: any) {
      console.warn('Index creation warning:', error.message);
    }

    // Clean up any leftover migration tables and fix database schema
    try {
      this.db.exec('DROP TABLE IF EXISTS parameter_mappings_old');
      console.log('Cleaned up any leftover migration tables');
      // Check and fix historical_data table if it has foreign key issues
      try {
        this.db.prepare('SELECT COUNT(*) FROM historical_data LIMIT 1').get();
        console.log('✅ historical_data table is working properly');
      } catch (error: any) {
        if (error.message?.includes('parameter_mappings_old')) {
          console.log('🔧 Fixing historical_data table foreign key constraint...');
          this.db.exec('DROP TABLE IF EXISTS historical_data');
          this.db.exec(`
            CREATE TABLE historical_data (
              id TEXT PRIMARY KEY,
              mapping_id TEXT NOT NULL,
              timestamp INTEGER NOT NULL,
              value TEXT NOT NULL,
              quality TEXT NOT NULL
            )
          `);
          console.log('✅ Recreated historical_data table without foreign key constraint');
        }
      }
    } catch (error: any) {
      console.warn('Cleanup warning:', error.message);
    }

    // Add timestamp configuration columns to parameter_mappings table
    try {
      this.db.exec(`ALTER TABLE parameter_mappings ADD COLUMN input_format TEXT`);
      console.log('Added input_format column');
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE parameter_mappings ADD COLUMN input_timezone TEXT`);
      console.log('Added input_timezone column');
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE parameter_mappings ADD COLUMN output_format TEXT`);
      console.log('Added output_format column');
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE parameter_mappings ADD COLUMN output_timezone TEXT`);
      console.log('Added output_timezone column');
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    // System configuration table for global settings like Client ID
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS system_config (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        value TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // Modbus registers table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS modbus_registers (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        name TEXT NOT NULL,
        function_code INTEGER NOT NULL,
        address INTEGER NOT NULL,
        quantity INTEGER NOT NULL,
        data_type TEXT NOT NULL,
        byte_order TEXT,
        word_order TEXT,
        scale_factor REAL,
        offset REAL,
        unit TEXT,
        FOREIGN KEY (device_id) REFERENCES modbus_devices(id) ON DELETE CASCADE
      )
    `);

    // MQTT Broker configuration table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mqtt_broker_config (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        auto_start INTEGER NOT NULL DEFAULT 0,
        port INTEGER NOT NULL DEFAULT 1883,
        ws_port INTEGER,
        allow_anonymous INTEGER NOT NULL DEFAULT 1,
        username TEXT,
        password TEXT,
        use_tls INTEGER NOT NULL DEFAULT 0,
        tls_cert TEXT,
        tls_key TEXT,
        tls_ca TEXT,
        max_connections INTEGER NOT NULL DEFAULT 100,
        retained_messages INTEGER NOT NULL DEFAULT 1,
        persistence_enabled INTEGER NOT NULL DEFAULT 1,
        log_level TEXT NOT NULL DEFAULT 'warning',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    try {
      this.db.exec(`ALTER TABLE mqtt_broker_config ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    // MQTT devices table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mqtt_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_start INTEGER NOT NULL DEFAULT 0,
        broker TEXT NOT NULL,
        port INTEGER NOT NULL,
        protocol TEXT NOT NULL,
        client_id TEXT NOT NULL,
        username TEXT,
        password TEXT,
        qos INTEGER NOT NULL,
        topics TEXT NOT NULL,
        use_tls INTEGER NOT NULL DEFAULT 0,
        tls_cert TEXT,
        tls_key TEXT,
        tls_ca TEXT,
        reject_unauthorized INTEGER DEFAULT 1,
        keep_alive INTEGER NOT NULL DEFAULT 60,
        reconnect_period INTEGER NOT NULL DEFAULT 1000,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    try {
      this.db.exec(`ALTER TABLE mqtt_devices ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    // Parameter mappings table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS parameter_mappings (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parameter_id TEXT,
        description TEXT,
        source_type TEXT NOT NULL CHECK(source_type IN ('modbus', 'mqtt', 'system')),
        source_device_id TEXT NOT NULL,
        register_id TEXT,
        topic TEXT,
        json_path TEXT,
        mapped_name TEXT NOT NULL,
        unit TEXT,
        data_type TEXT NOT NULL,
        input_format TEXT,
        input_timezone TEXT,
        output_format TEXT,
        output_timezone TEXT,
        transform_expression TEXT,
        store_history INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.ensureParameterMappingsSchema();

    // Historical data table (time-series optimized)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS historical_data (
        id TEXT PRIMARY KEY,
        mapping_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        value TEXT NOT NULL,
        quality TEXT NOT NULL CHECK(quality IN ('good', 'bad', 'uncertain'))
      )
    `);

    // Create indices for time-series queries
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_historical_timestamp 
      ON historical_data(timestamp);
      
      CREATE INDEX IF NOT EXISTS idx_historical_mapping_timestamp 
      ON historical_data(mapping_id, timestamp);
    `);

    // Publishers table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS publishers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('mqtt', 'http')),
        enabled INTEGER NOT NULL DEFAULT 0,
        auto_start INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL CHECK(mode IN ('realtime', 'buffer', 'both')),
        mqtt_broker TEXT,
        mqtt_port INTEGER,
        mqtt_protocol TEXT,
        mqtt_topic TEXT,
        mqtt_qos INTEGER,
        mqtt_username TEXT,
        mqtt_password TEXT,
        mqtt_use_tls INTEGER,
        http_url TEXT,
        http_method TEXT,
        http_headers TEXT,
        use_jwt INTEGER,
        jwt_token TEXT,
        jwt_header TEXT,
        buffer_size INTEGER,
        buffer_flush_interval INTEGER,
        retry_attempts INTEGER,
        retry_delay INTEGER,
        mapping_ids TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // Must run after CREATE TABLE: on a fresh database ALTER before CREATE fails and the columns are never added.
    try {
      this.db.exec(`ALTER TABLE publishers ADD COLUMN json_format TEXT DEFAULT 'simple'`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE publishers ADD COLUMN custom_json_template TEXT`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE publishers ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    // Scheduled publishing fields
    try {
      this.db.exec(`ALTER TABLE publishers ADD COLUMN scheduled_enabled INTEGER NOT NULL DEFAULT 0`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE publishers ADD COLUMN scheduled_interval INTEGER`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE publishers ADD COLUMN scheduled_interval_unit TEXT`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning:', error.message);
      }
    }

    // Threshold-triggered HTTP publish rules
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threshold_publish_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        http_url TEXT NOT NULL,
        http_method TEXT NOT NULL CHECK(http_method IN ('POST', 'PUT')),
        http_headers TEXT,
        use_jwt INTEGER NOT NULL DEFAULT 0,
        jwt_token TEXT,
        jwt_header TEXT,
        json_format TEXT NOT NULL DEFAULT 'simple',
        custom_json_template TEXT,
        watched_mappings TEXT NOT NULL,
        snapshot_mapping_ids TEXT NOT NULL,
        cooldown_seconds INTEGER NOT NULL DEFAULT 0,
        last_triggered_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // Advanced rules (expression based) + event log
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS advanced_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        expression TEXT NOT NULL,
        inputs TEXT NOT NULL,
        snapshot_mapping_ids TEXT NOT NULL,
        actions TEXT NOT NULL,
        cooldown_seconds INTEGER NOT NULL DEFAULT 0,
        re_trigger_mode TEXT,
        re_trigger_interval_seconds INTEGER,
        timer_interval_seconds INTEGER,
        last_triggered_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS advanced_rule_events (
        id TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL,
        rule_name TEXT NOT NULL,
        severity TEXT NOT NULL CHECK(severity IN ('info','warning','error')),
        message TEXT NOT NULL,
        triggered_at INTEGER NOT NULL,
        payload TEXT,
        created_at INTEGER NOT NULL
      )
    `);

    // Buffer queue table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS buffer_queue (
        id TEXT PRIMARY KEY,
        publisher_id TEXT NOT NULL,
        data TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_attempt INTEGER,
        status TEXT NOT NULL CHECK(status IN ('pending', 'failed', 'sent')),
        FOREIGN KEY (publisher_id) REFERENCES publishers(id) ON DELETE CASCADE
      )
    `);

    // Create index for buffer queue processing
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_buffer_status_timestamp 
      ON buffer_queue(status, timestamp);
    `);

    // SPARING Configuration table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sparing_config (
        id TEXT PRIMARY KEY,
        logger_id TEXT NOT NULL,
        api_base TEXT,
        api_secret_url TEXT,
        api_send_hourly_url TEXT,
        api_send_2min_url TEXT,
        api_testing_url TEXT,
        api_secret TEXT,
        api_secret_fetched_at INTEGER,
        enabled INTEGER NOT NULL DEFAULT 0,
        send_mode TEXT NOT NULL DEFAULT 'hourly' CHECK(send_mode IN ('hourly', '2min', 'both')),
        last_hourly_send INTEGER,
        last_2min_send INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // SPARING Parameter Mappings table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sparing_mappings (
        id TEXT PRIMARY KEY,
        sparing_param TEXT NOT NULL,
        mapping_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      )
    `);

    // Migrations for sparing_config new columns
    try {
      this.db.exec(`ALTER TABLE sparing_config ADD COLUMN last_2min_send INTEGER`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning (sparing_config.last_2min_send):', error.message);
      }
    }
    try {
      this.db.exec(`ALTER TABLE sparing_config ADD COLUMN api_base TEXT`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning (sparing_config.api_base):', error.message);
      }
    }
    try {
      this.db.exec(`ALTER TABLE sparing_config ADD COLUMN api_secret_url TEXT`);
      this.db.exec(`ALTER TABLE sparing_config ADD COLUMN api_send_hourly_url TEXT`);
      this.db.exec(`ALTER TABLE sparing_config ADD COLUMN api_send_2min_url TEXT`);
      this.db.exec(`ALTER TABLE sparing_config ADD COLUMN api_testing_url TEXT`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning (sparing_config.api_*_url):', error.message);
      }
    }

    // Retry configuration fields
    try {
      this.db.exec(`ALTER TABLE sparing_config ADD COLUMN retry_max_attempts INTEGER`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning (sparing_config.retry_max_attempts):', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE sparing_config ADD COLUMN retry_interval_minutes INTEGER`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning (sparing_config.retry_interval_minutes):', error.message);
      }
    }

    try {
      this.db.exec(`ALTER TABLE sparing_config ADD COLUMN retry_all_failed_on_reconnect INTEGER DEFAULT 0`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn(
          'Database migration warning (sparing_config.retry_all_failed_on_reconnect):',
          error.message
        );
      }
    }

    // Threshold publish rules: watched devices for connection alerts
    try {
      this.db.exec(`ALTER TABLE threshold_publish_rules ADD COLUMN watched_devices TEXT`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning (threshold_publish_rules.watched_devices):', error.message);
      }
    }

    // Threshold publish rules: re-trigger mode for value breach
    try {
      this.db.exec(`ALTER TABLE threshold_publish_rules ADD COLUMN re_trigger_mode TEXT`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning (threshold_publish_rules.re_trigger_mode):', error.message);
      }
    }
    try {
      this.db.exec(`ALTER TABLE threshold_publish_rules ADD COLUMN re_trigger_interval_seconds INTEGER`);
    } catch (error: any) {
      if (!error.message?.includes('duplicate column name')) {
        console.warn('Database migration warning (threshold_publish_rules.re_trigger_interval_seconds):', error.message);
      }
    }

    // SPARING Send Queue table (for retry logic)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sparing_queue (
        id TEXT PRIMARY KEY,
        send_type TEXT NOT NULL CHECK(send_type IN ('hourly', '2min', 'testing')),
        hour_timestamp INTEGER NOT NULL,
        payload TEXT NOT NULL,
        records_count INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'sending', 'sent', 'failed')),
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at INTEGER,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      )
    `);

    // SPARING Send Logs table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sparing_logs (
        id TEXT PRIMARY KEY,
        send_type TEXT NOT NULL CHECK(send_type IN ('hourly', '2min', 'testing')),
        hour_timestamp INTEGER,
        records_count INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('success', 'failed')),
        response TEXT,
        duration_ms INTEGER,
        timestamp INTEGER NOT NULL
      )
    `);

    // Create indices for SPARING tables
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sparing_queue_status 
      ON sparing_queue(status, hour_timestamp);
      
      CREATE INDEX IF NOT EXISTS idx_sparing_logs_timestamp 
      ON sparing_logs(timestamp DESC);
      
      CREATE INDEX IF NOT EXISTS idx_sparing_mappings_param 
      ON sparing_mappings(sparing_param);
    `);

    // KLH TMAT (Monitoring TMAT API v1.2)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tmat_config (
        id TEXT PRIMARY KEY,
        device_id_unik TEXT NOT NULL,
        api_key TEXT,
        api_url TEXT,
        enabled INTEGER NOT NULL DEFAULT 0,
        push_interval_seconds INTEGER NOT NULL DEFAULT 60,
        last_send INTEGER,
        retry_max_attempts INTEGER,
        retry_interval_minutes INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tmat_mappings (
        id TEXT PRIMARY KEY,
        tmat_param TEXT NOT NULL,
        mapping_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      )
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tmat_queue (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'sending', 'sent', 'failed')),
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at INTEGER,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      )
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tmat_logs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK(status IN ('success', 'failed')),
        response TEXT,
        duration_ms INTEGER,
        timestamp INTEGER NOT NULL
      )
    `);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tmat_queue_status ON tmat_queue(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_tmat_logs_timestamp ON tmat_logs(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_tmat_mappings_param ON tmat_mappings(tmat_param);
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS email_notification_settings (
        id TEXT PRIMARY KEY,
        smtp_host TEXT,
        smtp_port INTEGER DEFAULT 587,
        smtp_secure INTEGER DEFAULT 0,
        smtp_user TEXT,
        smtp_password TEXT,
        from_address TEXT,
        to_addresses TEXT,
        schedule_enabled INTEGER DEFAULT 0,
        schedule_time TEXT DEFAULT '08:00',
        schedule_include_sparing INTEGER DEFAULT 1,
        schedule_include_app_log INTEGER DEFAULT 0,
        schedule_only_if_activity INTEGER DEFAULT 0,
        trigger_sparing_failure INTEGER DEFAULT 1,
        trigger_cooldown_minutes INTEGER DEFAULT 60,
        last_scheduled_run_date TEXT,
        last_trigger_sent_at INTEGER,
        updated_at INTEGER NOT NULL DEFAULT 0
      )
    `);
    try {
      const ex = this.db.prepare('SELECT 1 FROM email_notification_settings WHERE id = ?').get('default');
      if (!ex) {
        this.db
          .prepare(
            `INSERT INTO email_notification_settings (id, schedule_time, updated_at) VALUES ('default', '08:00', ?)`
          )
          .run(Date.now());
      }
    } catch (e: any) {
      console.warn('email_notification_settings seed:', e?.message);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_notification_settings (
        id TEXT PRIMARY KEY,
        enabled INTEGER DEFAULT 0,
        api_base_url TEXT DEFAULT 'https://jogja.wablas.com',
        token TEXT,
        secret_key TEXT,
        phone_numbers TEXT,
        notify_threshold_alerts INTEGER DEFAULT 1,
        notify_advanced_alerts INTEGER DEFAULT 1,
        notify_disk_low INTEGER DEFAULT 1,
        notify_connectivity_recovery INTEGER DEFAULT 1,
        notify_sparing_response INTEGER DEFAULT 1,
        disk_free_percent_threshold REAL DEFAULT 10,
        cooldown_minutes INTEGER DEFAULT 30,
        last_threshold_sent_at INTEGER,
        last_advanced_sent_at INTEGER,
        last_disk_alert_at INTEGER,
        last_connectivity_sent_at INTEGER,
        last_sparing_response_sent_at INTEGER,
        updated_at INTEGER NOT NULL DEFAULT 0
      )
    `);
    try {
      const waEx = this.db.prepare('SELECT 1 FROM whatsapp_notification_settings WHERE id = ?').get('default');
      if (!waEx) {
        this.db
          .prepare(
            `INSERT INTO whatsapp_notification_settings (id, api_base_url, updated_at) VALUES ('default', 'https://jogja.wablas.com', ?)`
          )
          .run(Date.now());
      }
    } catch (e: any) {
      console.warn('whatsapp_notification_settings seed:', e?.message);
    }

    const waAlters = [
      `ALTER TABLE whatsapp_notification_settings ADD COLUMN notify_connectivity_recovery INTEGER DEFAULT 1`,
      `ALTER TABLE whatsapp_notification_settings ADD COLUMN notify_sparing_response INTEGER DEFAULT 1`,
      `ALTER TABLE whatsapp_notification_settings ADD COLUMN last_connectivity_sent_at INTEGER`,
      `ALTER TABLE whatsapp_notification_settings ADD COLUMN last_sparing_response_sent_at INTEGER`,
    ];
    for (const sql of waAlters) {
      try {
        this.db.exec(sql);
      } catch (error: any) {
        if (!error.message?.includes('duplicate column name')) {
          console.warn('Database migration warning:', error.message);
        }
      }
    }
  }

  async createDefaultUser(): Promise<void> {
    const existingUser = this.db.prepare('SELECT id FROM users LIMIT 1').get();
    if (!existingUser) {
      const hashedPassword = await bcrypt.hash('admin', 10);
      this.db
        .prepare('INSERT INTO users (id, username, password, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(uuidv4(), 'admin', hashedPassword, 'admin', Date.now());
    }
  }

  // User operations
  getUsers(): User[] {
    return this.db
      .prepare('SELECT id, username, role, created_at as createdAt FROM users')
      .all() as User[];
  }

  getUserByUsername(username: string): any {
    const row = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!row) return undefined;
    return {
      ...row,
      createdAt: (row as any).created_at,
    };
  }

  async createUser(user: { username: string; password: string; role: 'admin' | 'viewer' | 'guest' }): Promise<User> {
    const id = uuidv4();
    const hashedPassword = await bcrypt.hash(user.password, 10);
    const createdAt = Date.now();
    this.db
      .prepare('INSERT INTO users (id, username, password, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, user.username, hashedPassword, user.role, createdAt);
    return { id, username: user.username, role: user.role, createdAt };
  }

  updateUserPassword(username: string, hashedPassword: string): void {
    const row = this.db.prepare('SELECT id FROM users WHERE username = ?').get(username) as any;
    if (!row) throw new Error('User not found');
    this.db.prepare('UPDATE users SET password = ? WHERE username = ?').run(hashedPassword, username);
  }

  // Modbus Device operations
  getModbusDevices(): ModbusDevice[] {
    const rows = this.db.prepare('SELECT * FROM modbus_devices ORDER BY created_at DESC').all();
    return rows.map((row) => this.rowToModbusDevice(row as any));
  }

  getModbusDeviceById(id: string): ModbusDevice | undefined {
    const row = this.db.prepare('SELECT * FROM modbus_devices WHERE id = ?').get(id);
    return row ? this.rowToModbusDevice(row as any) : undefined;
  }

  createModbusDevice(device: Partial<ModbusDevice>): ModbusDevice {
    const id = uuidv4();
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO modbus_devices (
          id, name, type, enabled, auto_start, host, port, serial_port, baud_rate,
          data_bits, stop_bits, parity, slave_id, poll_interval, record_interval, timeout,
          retry_attempts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        device.name,
        device.type,
        device.enabled ? 1 : 0,
        device.autoStart ? 1 : 0,
        device.host,
        device.port,
        device.serialPort,
        device.baudRate,
        device.dataBits,
        device.stopBits,
        device.parity,
        device.slaveId,
        device.pollInterval,
        device.recordInterval || 5000,
        device.timeout,
        device.retryAttempts,
        now,
        now
      );
    return {
      ...device,
      id,
      createdAt: now,
      updatedAt: now,
      autoStart: !!device.autoStart,
    } as ModbusDevice;
  }

  updateModbusDevice(id: string, device: Partial<ModbusDevice>): void {
    const updates: string[] = [];
    const values: any[] = [];
    Object.entries(device).forEach(([key, value]) => {
      if (key !== 'id' && key !== 'createdAt') {
        const snakeKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        updates.push(`${snakeKey} = ?`);
        if (typeof value === 'boolean') {
          values.push(value ? 1 : 0);
        } else {
          values.push(value);
        }
      }
    });
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      values.push(Date.now());
      values.push(id);
      this.db.prepare(`UPDATE modbus_devices SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }
  }

  deleteModbusDevice(id: string): void {
    this.db.prepare('DELETE FROM modbus_devices WHERE id = ?').run(id);
  }

  // Modbus Register operations
  getModbusRegisters(deviceId: string): ModbusRegister[] {
    const rows = this.db.prepare('SELECT * FROM modbus_registers WHERE device_id = ?').all(deviceId);
    return rows.map((row) => this.rowToModbusRegister(row as any));
  }

  createModbusRegister(register: Partial<ModbusRegister>): ModbusRegister {
    const id = uuidv4();
    this.db
      .prepare(`
        INSERT INTO modbus_registers (
          id, device_id, name, function_code, address, quantity, data_type,
          byte_order, word_order, scale_factor, offset, unit
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        register.deviceId,
        register.name,
        register.functionCode,
        register.address,
        register.quantity,
        register.dataType,
        register.byteOrder,
        register.wordOrder,
        register.scaleFactor,
        register.offset,
        register.unit
      );
    return { ...register, id } as ModbusRegister;
  }

  updateModbusRegister(id: string, register: Partial<ModbusRegister>): void {
    const updates: string[] = [];
    const values: any[] = [];
    Object.entries(register).forEach(([key, value]) => {
      if (key !== 'id') {
        const snakeKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        updates.push(`${snakeKey} = ?`);
        values.push(value);
      }
    });
    if (updates.length > 0) {
      values.push(id);
      this.db.prepare(`UPDATE modbus_registers SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }
  }

  deleteModbusRegister(id: string): void {
    this.db.prepare('DELETE FROM modbus_registers WHERE id = ?').run(id);
  }

  getModbusRegisterById(id: string): ModbusRegister | undefined {
    const row = this.db.prepare('SELECT * FROM modbus_registers WHERE id = ?').get(id);
    return row ? this.rowToModbusRegister(row as any) : undefined;
  }

  // MQTT Device operations
  getMqttDevices(): MqttDevice[] {
    const rows = this.db.prepare('SELECT * FROM mqtt_devices ORDER BY created_at DESC').all();
    return rows.map((row) => this.rowToMqttDevice(row as any));
  }

  getMqttDeviceById(id: string): MqttDevice | undefined {
    const row = this.db.prepare('SELECT * FROM mqtt_devices WHERE id = ?').get(id);
    return row ? this.rowToMqttDevice(row as any) : undefined;
  }

  createMqttDevice(device: Partial<MqttDevice>): MqttDevice {
    const id = uuidv4();
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO mqtt_devices (
          id, name, enabled, auto_start, broker, port, protocol, client_id, username, password,
          qos, topics, use_tls, tls_cert, tls_key, tls_ca, reject_unauthorized,
          keep_alive, reconnect_period, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        device.name,
        device.enabled ? 1 : 0,
        device.autoStart ? 1 : 0,
        device.broker,
        device.port,
        device.protocol,
        device.clientId,
        device.username,
        device.password,
        device.qos,
        JSON.stringify(device.topics),
        device.useTls ? 1 : 0,
        device.tlsCert,
        device.tlsKey,
        device.tlsCa,
        device.rejectUnauthorized ? 1 : 0,
        device.keepAlive,
        device.reconnectPeriod,
        now,
        now
      );
    return {
      ...device,
      id,
      createdAt: now,
      updatedAt: now,
      autoStart: !!device.autoStart,
    } as MqttDevice;
  }

  updateMqttDevice(id: string, device: Partial<MqttDevice>): void {
    const updates: string[] = [];
    const values: any[] = [];
    Object.entries(device).forEach(([key, value]) => {
      if (key !== 'id' && key !== 'createdAt') {
        const snakeKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        if (key === 'topics') {
          updates.push(`${snakeKey} = ?`);
          values.push(JSON.stringify(value));
        } else {
          updates.push(`${snakeKey} = ?`);
          if (typeof value === 'boolean') {
            values.push(value ? 1 : 0);
          } else {
            values.push(value);
          }
        }
      }
    });
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      values.push(Date.now());
      values.push(id);
      this.db.prepare(`UPDATE mqtt_devices SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }
  }

  deleteMqttDevice(id: string): void {
    this.db.prepare('DELETE FROM mqtt_devices WHERE id = ?').run(id);
  }

  /**
   * Get or create a virtual MQTT device for the local broker
   * This device is used for parameter mappings but doesn't create an actual connection
   */
  getOrCreateLocalBrokerDevice(): MqttDevice {
    const VIRTUAL_DEVICE_ID = 'local-broker-virtual';
    let device = this.getMqttDeviceById(VIRTUAL_DEVICE_ID);
    if (!device) {
      const now = Date.now();
      this.db
        .prepare(`
          INSERT INTO mqtt_devices (
          id, name, enabled, auto_start, broker, port, protocol, client_id, qos,
            topics, use_tls, keep_alive, reconnect_period, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          VIRTUAL_DEVICE_ID,
          'Local MQTT Broker (Internal)',
          0,
        0,
          '127.0.0.1',
          11883,
          'mqtt',
          'local-broker-internal',
          0,
          JSON.stringify(['#']),
          0,
          60,
          1000,
          now,
          now
        );
      device = this.getMqttDeviceById(VIRTUAL_DEVICE_ID);
      console.log('Created virtual local broker device for parameter mappings');
    }
    return device!;
  }

  // MQTT Broker operations
  getMqttBrokerConfig(): MqttBrokerConfig | undefined {
    const row = this.db.prepare('SELECT * FROM mqtt_broker_config ORDER BY created_at DESC LIMIT 1').get();
    return row ? this.rowToMqttBrokerConfig(row as any) : undefined;
  }

  createMqttBrokerConfig(config: Partial<MqttBrokerConfig>): MqttBrokerConfig {
    const id = uuidv4();
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO mqtt_broker_config (
          id, name, enabled, auto_start, port, ws_port, allow_anonymous, username, password,
          use_tls, tls_cert, tls_key, tls_ca, max_connections, retained_messages,
          persistence_enabled, log_level, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        config.name,
        config.enabled ? 1 : 0,
        config.autoStart ? 1 : 0,
        config.port,
        config.wsPort,
        config.allowAnonymous ? 1 : 0,
        config.username,
        config.password,
        config.useTls ? 1 : 0,
        config.tlsCert,
        config.tlsKey,
        config.tlsCa,
        config.maxConnections,
        config.retainedMessages ? 1 : 0,
        config.persistenceEnabled ? 1 : 0,
        config.logLevel,
        now,
        now
      );
    return { ...config, id, createdAt: now, updatedAt: now, autoStart: !!config.autoStart } as MqttBrokerConfig;
  }

  updateMqttBrokerConfig(id: string, config: Partial<MqttBrokerConfig>): void {
    const updates: string[] = [];
    const values: any[] = [];
    Object.entries(config).forEach(([key, value]) => {
      if (key !== 'id' && key !== 'createdAt') {
        const snakeKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        updates.push(`${snakeKey} = ?`);
        if (typeof value === 'boolean') {
          values.push(value ? 1 : 0);
        } else {
          values.push(value);
        }
      }
    });
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      values.push(Date.now());
      values.push(id);
      this.db.prepare(`UPDATE mqtt_broker_config SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }
  }

  deleteMqttBrokerConfig(id: string): void {
    this.db.prepare('DELETE FROM mqtt_broker_config WHERE id = ?').run(id);
  }

  // Parameter Mapping operations
  getParameterMappings(): ParameterMapping[] {
    const rows = this.db.prepare('SELECT * FROM parameter_mappings ORDER BY created_at DESC').all();
    return rows.map((row) => this.rowToParameterMapping(row as any));
  }

  getParameterMappingById(id: string): ParameterMapping | undefined {
    const row = this.db.prepare('SELECT * FROM parameter_mappings WHERE id = ?').get(id);
    return row ? this.rowToParameterMapping(row as any) : undefined;
  }

  createParameterMapping(mapping: Partial<ParameterMapping>): ParameterMapping {
    this.ensureParameterMappingsSchema();
    const id = uuidv4();
    const now = Date.now();
    const parameterId = mapping.parameterId?.trim() || null;
    const inputFormat = mapping.inputFormat?.trim() || null;
    const inputTimezone = mapping.inputTimezone?.trim() || null;
    const outputFormat = mapping.outputFormat?.trim() || null;
    const outputTimezone = mapping.outputTimezone?.trim() || null;
    const sourceDeviceId =
      mapping.sourceType === 'system'
        ? mapping.sourceDeviceId || 'system-timestamp'
        : mapping.sourceDeviceId;

    const storeHistoryFlag = defaultStoreHistoryForMapping(
      mapping.sourceType,
      sourceDeviceId,
      mapping.storeHistory
    )
      ? 1
      : 0;

    // Validate parameterId uniqueness if provided
    if (parameterId) {
      const existing = this.db.prepare('SELECT id FROM parameter_mappings WHERE parameter_id = ?').get(parameterId);
      if (existing) {
        throw new Error(`Parameter ID "${parameterId}" already exists. Please use a unique ID.`);
      }
    }

    this.db
      .prepare(`
        INSERT INTO parameter_mappings (
          id, name, parameter_id, description, source_type, source_device_id, register_id,
          topic, json_path, mapped_name, unit, data_type, input_format, input_timezone,
          output_format, output_timezone, transform_expression, store_history, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        mapping.name,
        parameterId,
        mapping.description,
        mapping.sourceType,
        sourceDeviceId,
        mapping.registerId,
        mapping.topic,
        mapping.jsonPath,
        mapping.mappedName,
        mapping.unit,
        mapping.dataType,
        inputFormat,
        inputTimezone,
        outputFormat,
        outputTimezone,
        mapping.transformExpression,
        storeHistoryFlag,
        now,
        now
      );
    return {
      ...mapping,
      id,
      sourceDeviceId: sourceDeviceId as string,
      storeHistory: storeHistoryFlag === 1,
      createdAt: now,
      updatedAt: now,
    } as ParameterMapping;
  }

  updateParameterMapping(id: string, mapping: Partial<ParameterMapping>): void {
    this.ensureParameterMappingsSchema();

    const processed: Partial<ParameterMapping> = { ...mapping };

    if (processed.parameterId !== undefined) {
      const trimmed = processed.parameterId?.trim() || '';
      processed.parameterId = trimmed.length > 0 ? trimmed : undefined;
    }
    if (processed.inputFormat !== undefined) {
      const trimmed = processed.inputFormat?.trim() || '';
      processed.inputFormat = trimmed.length > 0 ? trimmed : undefined;
    }
    if (processed.inputTimezone !== undefined) {
      const trimmed = processed.inputTimezone?.trim() || '';
      processed.inputTimezone = trimmed.length > 0 ? trimmed : undefined;
    }
    if (processed.outputFormat !== undefined) {
      const trimmed = processed.outputFormat?.trim() || '';
      processed.outputFormat = trimmed.length > 0 ? trimmed : undefined;
    }
    if (processed.outputTimezone !== undefined) {
      const trimmed = processed.outputTimezone?.trim() || '';
      processed.outputTimezone = trimmed.length > 0 ? trimmed : undefined;
    }
    if (processed.sourceType === 'system' && (!processed.sourceDeviceId || processed.sourceDeviceId.trim() === '')) {
      processed.sourceDeviceId = 'system-timestamp';
    }

    if (processed.parameterId) {
      const existing = this.db
        .prepare('SELECT id FROM parameter_mappings WHERE parameter_id = ? AND id != ?')
        .get(processed.parameterId, id);
      if (existing) {
        throw new Error(`Parameter ID "${processed.parameterId}" already exists. Please use a unique ID.`);
      }
    }

    const updates: string[] = [];
    const values: any[] = [];
    Object.entries(processed).forEach(([key, value]) => {
      if (key !== 'id' && key !== 'createdAt') {
        const snakeKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        updates.push(`${snakeKey} = ?`);
        if (typeof value === 'boolean') {
          values.push(value ? 1 : 0);
        } else {
          values.push(value ?? null);
        }
      }
    });
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      values.push(Date.now());
      values.push(id);
      this.db.prepare(`UPDATE parameter_mappings SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }
  }

  private ensureParameterMappingsSchema(): void {
    if (this.parameterMappingsSchemaChecked) {
      return;
    }

    this.parameterMappingsSchemaChecked = true;

    const tableSqlRow = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'parameter_mappings'`)
      .get() as { sql?: string } | undefined;

    if (tableSqlRow?.sql && !tableSqlRow.sql.includes("'system'")) {
      console.log('⚙️ Migrating parameter_mappings table to support system source type...');
      this.db.exec('BEGIN TRANSACTION');
      try {
        this.db.exec(`
          ALTER TABLE parameter_mappings RENAME TO parameter_mappings_old_v1;

          CREATE TABLE parameter_mappings (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            parameter_id TEXT,
            description TEXT,
            source_type TEXT NOT NULL CHECK(source_type IN ('modbus', 'mqtt', 'system')),
            source_device_id TEXT NOT NULL,
            register_id TEXT,
            topic TEXT,
            json_path TEXT,
            mapped_name TEXT NOT NULL,
            unit TEXT,
            data_type TEXT NOT NULL,
            input_format TEXT,
            input_timezone TEXT,
            output_format TEXT,
            output_timezone TEXT,
            transform_expression TEXT,
            store_history INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          INSERT INTO parameter_mappings (
            id, name, parameter_id, description, source_type, source_device_id,
            register_id, topic, json_path, mapped_name, unit, data_type,
            input_format, input_timezone, output_format, output_timezone,
            transform_expression, store_history, created_at, updated_at
          )
          SELECT
            id, name, parameter_id, description, source_type, source_device_id,
            register_id, topic, json_path, mapped_name, unit, data_type,
            input_format, input_timezone, output_format, output_timezone,
            transform_expression, store_history, created_at, updated_at
          FROM parameter_mappings_old_v1;

          DROP TABLE parameter_mappings_old_v1;
        `);
        this.db.exec('COMMIT');
        console.log('✅ parameter_mappings table migrated successfully.');
      } catch (error: any) {
        console.error('Failed to migrate parameter_mappings table:', error);
        this.db.exec('ROLLBACK');
        this.parameterMappingsSchemaChecked = false;
        throw error;
      }
    }
    // Ensure system mappings have a source device id
    this.db
      .prepare(
        `UPDATE parameter_mappings SET source_device_id = 'system-timestamp' WHERE source_type = 'system' AND (source_device_id IS NULL OR TRIM(source_device_id) = '')`
      )
      .run();

    this.migrateDisableBulkySystemHistory();
    this.migrateDefaultHistoryRetention();
  }

  /**
   * One-time: if history retention was never configured, default to 90 days so
   * scada.db cannot grow forever on unattended loggers.
   */
  private migrateDefaultHistoryRetention(): void {
    try {
      if (this.getSystemConfig('migration:defaultHistoryRetention90') === '1') {
        return;
      }
      if (this.getSystemConfig('data:retentionDays') === undefined) {
        this.setSystemConfig('data:retentionDays', '90');
        getLogger().info('[migration] Set default historical data retention to 90 days');
      }
      this.setSystemConfig('migration:defaultHistoryRetention90', '1');
    } catch (e: any) {
      getLogger().warn(`[migration] defaultHistoryRetention90 skipped: ${e?.message || e}`);
    }
  }

  /**
   * One-time: turn off store_history for SPARING response desc/raw on existing loggers.
   * Live values still emit via dataMapped (and DataMapper notifies publishers for live-only
   * mappings); history of large identical API strings previously grew scada.db to tens of GB
   * when written on every Modbus poll.
   */
  private migrateDisableBulkySystemHistory(): void {
    try {
      if (this.getSystemConfig('migration:bulkySystemHistoryOff') === '1') {
        return;
      }
      const now = Date.now();
      const result = this.db
        .prepare(
          `UPDATE parameter_mappings
           SET store_history = 0, updated_at = ?
           WHERE source_type = 'system'
             AND source_device_id IN (?, ?)
             AND store_history = 1`
        )
        .run(
          now,
          SYSTEM_TELEMETRY_SOURCE_IDS.SPARING_RESPONSE_DESC,
          SYSTEM_TELEMETRY_SOURCE_IDS.SPARING_RESPONSE_RAW
        );
      this.setSystemConfig('migration:bulkySystemHistoryOff', '1');
      if (result.changes > 0) {
        getLogger().info(
          `[migration] Disabled store_history on ${result.changes} bulky SPARING response mapping(s) (${BULKY_SYSTEM_HISTORY_SOURCE_IDS.join(', ')})`
        );
      }
    } catch (e: any) {
      getLogger().warn(
        `[migration] bulkySystemHistoryOff skipped: ${e?.message || e}`
      );
    }
  }

  deleteParameterMapping(id: string): void {
    this.db.prepare('DELETE FROM parameter_mappings WHERE id = ?').run(id);
  }

  // Threshold-triggered HTTP publish rule operations
  getThresholdPublishRules(): ThresholdPublishRule[] {
    const rows = this.db.prepare('SELECT * FROM threshold_publish_rules ORDER BY created_at DESC').all();
    return rows.map((row) => this.rowToThresholdPublishRule(row as any));
  }

  getThresholdPublishRuleById(id: string): ThresholdPublishRule | undefined {
    const row = this.db.prepare('SELECT * FROM threshold_publish_rules WHERE id = ?').get(id);
    return row ? this.rowToThresholdPublishRule(row as any) : undefined;
  }

  createThresholdPublishRule(rule: Partial<ThresholdPublishRule>): ThresholdPublishRule {
    const id = uuidv4();
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO threshold_publish_rules (
          id, name, enabled, http_url, http_method, http_headers, use_jwt, jwt_token,
          jwt_header, json_format, custom_json_template, watched_mappings, watched_devices, snapshot_mapping_ids,
          cooldown_seconds, re_trigger_mode, re_trigger_interval_seconds, last_triggered_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        rule.name,
        rule.enabled === false ? 0 : 1,
        rule.httpUrl,
        rule.httpMethod || 'POST',
        rule.httpHeaders ? JSON.stringify(rule.httpHeaders) : null,
        rule.useJwt ? 1 : 0,
        rule.jwtToken,
        rule.jwtHeader,
        rule.jsonFormat || 'simple',
        rule.customJsonTemplate,
        JSON.stringify(rule.watchedMappings || []),
        JSON.stringify(rule.watchedDevices || []),
        JSON.stringify(rule.snapshotMappingIds || []),
        rule.cooldownSeconds || 0,
        rule.reTriggerMode ?? null,
        rule.reTriggerIntervalSeconds ?? null,
        rule.lastTriggeredAt ?? null,
        now,
        now
      );

    return {
      ...rule,
      id,
      enabled: rule.enabled !== false,
      httpMethod: (rule.httpMethod || 'POST') as 'POST' | 'PUT',
      jsonFormat: rule.jsonFormat || 'simple',
      watchedMappings: rule.watchedMappings || [],
      watchedDevices: rule.watchedDevices || [],
      snapshotMappingIds: rule.snapshotMappingIds || [],
      cooldownSeconds: rule.cooldownSeconds || 0,
      createdAt: now,
      updatedAt: now,
    } as ThresholdPublishRule;
  }

  updateThresholdPublishRule(id: string, rule: Partial<ThresholdPublishRule>): void {
    const updates: string[] = [];
    const values: any[] = [];
    Object.entries(rule).forEach(([key, value]) => {
      if (key !== 'id' && key !== 'createdAt') {
        const snakeKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        updates.push(`${snakeKey} = ?`);
        if (key === 'httpHeaders' || key === 'watchedMappings' || key === 'watchedDevices' || key === 'snapshotMappingIds') {
          values.push(value != null ? JSON.stringify(value) : null);
        } else if (typeof value === 'boolean') {
          values.push(value ? 1 : 0);
        } else {
          values.push(value ?? null);
        }
      }
    });
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      values.push(Date.now());
      values.push(id);
      this.db.prepare(`UPDATE threshold_publish_rules SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }
  }

  deleteThresholdPublishRule(id: string): void {
    this.db.prepare('DELETE FROM threshold_publish_rules WHERE id = ?').run(id);
  }

  // Advanced rule operations
  getAdvancedRules(): AdvancedRule[] {
    const rows = this.db.prepare('SELECT * FROM advanced_rules ORDER BY created_at DESC').all() as any[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      enabled: Boolean(r.enabled),
      expression: r.expression,
      inputs: JSON.parse(r.inputs || '[]'),
      snapshotMappingIds: JSON.parse(r.snapshot_mapping_ids || '[]'),
      actions: JSON.parse(r.actions || '{}'),
      cooldownSeconds: r.cooldown_seconds || 0,
      reTriggerMode: r.re_trigger_mode || undefined,
      reTriggerIntervalSeconds: r.re_trigger_interval_seconds || undefined,
      timerIntervalSeconds: r.timer_interval_seconds || undefined,
      lastTriggeredAt: r.last_triggered_at ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })) as AdvancedRule[];
  }

  getAdvancedRuleById(id: string): AdvancedRule | undefined {
    const r = this.db.prepare('SELECT * FROM advanced_rules WHERE id = ?').get(id) as any;
    if (!r) return undefined;
    return {
      id: r.id,
      name: r.name,
      enabled: Boolean(r.enabled),
      expression: r.expression,
      inputs: JSON.parse(r.inputs || '[]'),
      snapshotMappingIds: JSON.parse(r.snapshot_mapping_ids || '[]'),
      actions: JSON.parse(r.actions || '{}'),
      cooldownSeconds: r.cooldown_seconds || 0,
      reTriggerMode: r.re_trigger_mode || undefined,
      reTriggerIntervalSeconds: r.re_trigger_interval_seconds || undefined,
      timerIntervalSeconds: r.timer_interval_seconds || undefined,
      lastTriggeredAt: r.last_triggered_at ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    } as AdvancedRule;
  }

  createAdvancedRule(rule: Partial<AdvancedRule>): AdvancedRule {
    const id = uuidv4();
    const now = Date.now();
    const enabled = rule.enabled !== false ? 1 : 0;
    const inputs = JSON.stringify(rule.inputs || []);
    const snapshot = JSON.stringify(rule.snapshotMappingIds || []);
    const actions = JSON.stringify(rule.actions || {});
    const cooldown = Math.max(0, Math.floor(rule.cooldownSeconds || 0));
    const reMode = rule.reTriggerMode ?? null;
    const reInt = rule.reTriggerIntervalSeconds ?? null;
    const timer = rule.timerIntervalSeconds ?? null;
    const last = rule.lastTriggeredAt ?? null;

    this.db
      .prepare(
        `INSERT INTO advanced_rules (
          id, name, enabled, expression, inputs, snapshot_mapping_ids, actions,
          cooldown_seconds, re_trigger_mode, re_trigger_interval_seconds, timer_interval_seconds,
          last_triggered_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        rule.name || 'Advanced rule',
        enabled,
        rule.expression || 'false',
        inputs,
        snapshot,
        actions,
        cooldown,
        reMode,
        reInt,
        timer,
        last,
        now,
        now
      );

    return (this.getAdvancedRuleById(id) as AdvancedRule) ?? {
      id,
      name: rule.name || 'Advanced rule',
      enabled: enabled === 1,
      expression: rule.expression || 'false',
      inputs: rule.inputs || [],
      snapshotMappingIds: rule.snapshotMappingIds || [],
      actions: rule.actions || {},
      cooldownSeconds: cooldown,
      reTriggerMode: rule.reTriggerMode,
      reTriggerIntervalSeconds: rule.reTriggerIntervalSeconds,
      timerIntervalSeconds: rule.timerIntervalSeconds,
      lastTriggeredAt: rule.lastTriggeredAt,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateAdvancedRule(id: string, rule: Partial<AdvancedRule>): void {
    const updates: string[] = [];
    const values: any[] = [];
    Object.entries(rule).forEach(([k, v]) => {
      if (v === undefined) return;
      switch (k) {
        case 'name':
          updates.push('name = ?');
          values.push(v);
          break;
        case 'enabled':
          updates.push('enabled = ?');
          values.push(v ? 1 : 0);
          break;
        case 'expression':
          updates.push('expression = ?');
          values.push(v);
          break;
        case 'inputs':
          updates.push('inputs = ?');
          values.push(JSON.stringify(v || []));
          break;
        case 'snapshotMappingIds':
          updates.push('snapshot_mapping_ids = ?');
          values.push(JSON.stringify(v || []));
          break;
        case 'actions':
          updates.push('actions = ?');
          values.push(JSON.stringify(v || {}));
          break;
        case 'cooldownSeconds':
          updates.push('cooldown_seconds = ?');
          values.push(Math.max(0, Math.floor(Number(v) || 0)));
          break;
        case 'reTriggerMode':
          updates.push('re_trigger_mode = ?');
          values.push(v || null);
          break;
        case 'reTriggerIntervalSeconds':
          updates.push('re_trigger_interval_seconds = ?');
          values.push(v ?? null);
          break;
        case 'timerIntervalSeconds':
          updates.push('timer_interval_seconds = ?');
          values.push(v ?? null);
          break;
        case 'lastTriggeredAt':
          updates.push('last_triggered_at = ?');
          values.push(v ?? null);
          break;
        default:
          break;
      }
    });
    if (!updates.length) return;
    updates.push('updated_at = ?');
    values.push(Date.now());
    values.push(id);
    this.db.prepare(`UPDATE advanced_rules SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  }

  deleteAdvancedRule(id: string): void {
    this.db.prepare('DELETE FROM advanced_rules WHERE id = ?').run(id);
  }

  insertAdvancedRuleEvent(e: Omit<AdvancedRuleEvent, 'id'>): AdvancedRuleEvent {
    const id = uuidv4();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO advanced_rule_events (
          id, rule_id, rule_name, severity, message, triggered_at, payload, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        e.ruleId,
        e.ruleName,
        e.severity,
        e.message,
        e.triggeredAt,
        e.payload != null ? JSON.stringify(e.payload) : null,
        now
      );
    return { id, ...e };
  }

  getAdvancedRuleEvents(limit = 200): AdvancedRuleEvent[] {
    const safe = Math.max(1, Math.min(1000, Math.floor(limit || 200)));
    const rows = this.db
      .prepare('SELECT * FROM advanced_rule_events ORDER BY triggered_at DESC LIMIT ?')
      .all(safe) as any[];
    return rows.map((r) => ({
      id: r.id,
      ruleId: r.rule_id,
      ruleName: r.rule_name,
      severity: r.severity,
      message: r.message,
      triggeredAt: r.triggered_at,
      payload: r.payload ? JSON.parse(r.payload) : null,
    })) as AdvancedRuleEvent[];
  }

  // Historical Data operations
  insertHistoricalData(data: { mappingId: string; timestamp: number; value: any; quality: 'good' | 'bad' | 'uncertain' }): void {
    const id = uuidv4();
    try {
      this.db
        .prepare(`
          INSERT INTO historical_data (id, mapping_id, timestamp, value, quality)
          VALUES (?, ?, ?, ?, ?)
        `)
        .run(id, data.mappingId, data.timestamp, JSON.stringify(data.value), data.quality);
    } catch (error: any) {
      if (error.message?.includes('parameter_mappings_old')) {
        console.log('Fixing database migration issue...');
        try {
          this.db.exec('DROP TABLE IF EXISTS parameter_mappings_old');
          console.log('✅ Cleaned up problematic migration table');
          const tableExists = this.db
            .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='historical_data'`)
            .get();
          if (!tableExists) {
            console.log('Recreating historical_data table...');
            this.db.exec(`
              CREATE TABLE IF NOT EXISTS historical_data (
                id TEXT PRIMARY KEY,
                mapping_id TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                value TEXT NOT NULL,
                quality TEXT NOT NULL,
                FOREIGN KEY (mapping_id) REFERENCES parameter_mappings(id)
              )
            `);
            console.log('✅ Recreated historical_data table');
          }
          this.db
            .prepare(`
              INSERT INTO historical_data (id, mapping_id, timestamp, value, quality)
              VALUES (?, ?, ?, ?, ?)
            `)
            .run(id, data.mappingId, data.timestamp, JSON.stringify(data.value), data.quality);
          console.log('✅ Successfully inserted historical data after cleanup');
        } catch (retryError: any) {
          console.error('❌ Failed to insert historical data even after cleanup:', retryError.message);
          console.log('⚠️ Skipping historical data storage due to database issues');
        }
      } else {
        throw error;
      }
    }
  }

  private parseHistoricalValue(raw: unknown): any {
    if (typeof raw !== 'string') return raw;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  /**
   * Lightweight range query for publisher scheduled ticks (no full-table COUNTs).
   * Inclusive start / exclusive end to match schedule windows [from, to).
   */
  queryHistoricalDataRange(
    startTime: number,
    endTimeExclusive: number,
    mappingIds: string[] = [],
    limit = 5000
  ): HistoricalData[] {
    let query = `SELECT * FROM historical_data WHERE timestamp >= ? AND timestamp < ?`;
    const params: any[] = [startTime, endTimeExclusive];

    if (mappingIds.length > 0) {
      const placeholders = mappingIds.map(() => '?').join(',');
      query += ` AND mapping_id IN (${placeholders})`;
      params.push(...mappingIds);
    }

    query += ' ORDER BY timestamp ASC LIMIT ?';
    params.push(limit);

    const rows = this.db.prepare(query).all(...params) as any[];
    return rows.map((row) => ({
      id: row.id,
      mappingId: row.mapping_id,
      timestamp: row.timestamp,
      value: this.parseHistoricalValue(row.value),
      quality: row.quality,
    }));
  }

  /** Latest historical row per mapping inside [startTime, endTimeExclusive). */
  getLatestHistoricalDataInRange(
    startTime: number,
    endTimeExclusive: number,
    mappingIds: string[]
  ): Map<string, HistoricalData> {
    const result = new Map<string, HistoricalData>();
    if (mappingIds.length === 0 || endTimeExclusive <= startTime) {
      return result;
    }

    const placeholders = mappingIds.map(() => '?').join(',');
    const query = `
      SELECT h1.* FROM historical_data h1
      INNER JOIN (
        SELECT mapping_id, MAX(timestamp) as max_timestamp
        FROM historical_data
        WHERE timestamp >= ? AND timestamp < ?
          AND mapping_id IN (${placeholders})
        GROUP BY mapping_id
      ) h2 ON h1.mapping_id = h2.mapping_id AND h1.timestamp = h2.max_timestamp
    `;

    const rows = this.db.prepare(query).all(startTime, endTimeExclusive, ...mappingIds) as any[];
    rows.forEach((row) => {
      result.set(row.mapping_id, {
        id: row.id,
        mappingId: row.mapping_id,
        timestamp: row.timestamp,
        value: this.parseHistoricalValue(row.value),
        quality: row.quality,
      });
    });
    return result;
  }

  queryHistoricalData(startTime: number, endTime: number, mappingIds: string[] = []): HistoricalData[] {
    let query = `SELECT * FROM historical_data WHERE timestamp >= ? AND timestamp <= ?`;
    const params: any[] = [startTime, endTime];

    if (mappingIds.length > 0) {
      const placeholders = mappingIds.map(() => '?').join(',');
      query += ` AND mapping_id IN (${placeholders})`;
      params.push(...mappingIds);
    }

    query += ' ORDER BY timestamp ASC';

    const rows = this.db.prepare(query).all(...params) as any[];

    return rows.map((row) => ({
      id: row.id,
      mappingId: row.mapping_id,
      timestamp: row.timestamp,
      value: this.parseHistoricalValue(row.value),
      quality: row.quality,
    }));
  }

  getLatestHistoricalDataForMappings(mappingIds: string[]): Map<string, HistoricalData> {
    if (mappingIds.length === 0) {
      return new Map();
    }

    const placeholders = mappingIds.map(() => '?').join(',');
    // Get the latest value for each mapping ID
    const query = `
      SELECT h1.* FROM historical_data h1
      INNER JOIN (
        SELECT mapping_id, MAX(timestamp) as max_timestamp
        FROM historical_data
        WHERE mapping_id IN (${placeholders})
        GROUP BY mapping_id
      ) h2 ON h1.mapping_id = h2.mapping_id AND h1.timestamp = h2.max_timestamp
    `;

    const rows = this.db.prepare(query).all(...mappingIds) as any[];
    const result = new Map<string, HistoricalData>();

    rows.forEach((row) => {
      result.set(row.mapping_id, {
        id: row.id,
        mappingId: row.mapping_id,
        timestamp: row.timestamp,
        value: this.parseHistoricalValue(row.value),
        quality: row.quality,
      });
    });

    return result;
  }

  exportData(startTime: number, endTime: number, mappingIds: string[], format: 'csv' | 'json'): { path: string } {
    const data = this.queryHistoricalData(startTime, endTime, mappingIds);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
    const filename = `export_${timestamp}.${format}`;
    if (!fs.existsSync(this.exportDir)) fs.mkdirSync(this.exportDir, { recursive: true });
    const exportPath = path.join(this.exportDir, filename);

    if (format === 'csv') {
      const mappings = this.getParameterMappings();
      const header = 'Timestamp,Parameter,Value,Unit,Quality\n';
      const rows = data.map((row) => {
        const mapping = mappings.find((m) => m.id === row.mappingId);
        const value = typeof row.value === 'object' ? JSON.stringify(row.value) : row.value;
        return `${new Date(row.timestamp).toISOString()},${mapping?.mappedName || row.mappingId},${value},${mapping?.unit || ''},${row.quality}`;
      });
      fs.writeFileSync(exportPath, header + rows.join('\n'));
    } else {
      fs.writeFileSync(exportPath, JSON.stringify(data, null, 2));
    }

    return { path: exportPath };
  }

  private fileSizeIfExists(filePath: string): number {
    try {
      return fs.statSync(filePath).size;
    } catch {
      return 0;
    }
  }

  /** Sizes, row counts, and optional host disk usage for the data volume. */
  getDataStorageSummary(): DataStorageSummary {
    const row = this.db
      .prepare(`SELECT COUNT(*) as c, MIN(timestamp) as mn, MAX(timestamp) as mx FROM historical_data`)
      .get() as { c: number; mn: number | null; mx: number | null };

    let exportTotalBytes = 0;
    let exportFileCount = 0;
    if (fs.existsSync(this.exportDir)) {
      for (const name of fs.readdirSync(this.exportDir)) {
        if (!name.startsWith('export_')) continue;
        try {
          const st = fs.statSync(path.join(this.exportDir, name));
          exportTotalBytes += st.size;
          exportFileCount++;
        } catch {
          // ignore
        }
      }
    }

    const diskPath = path.dirname(this.dbPath);
    let disk: DataStorageDiskInfo | null = null;
    try {
      const statfsSync = (fs as any).statfsSync as ((p: string) => { bfree: number; bsize: number; blocks: number }) | undefined;
      if (typeof statfsSync === 'function') {
        const s = statfsSync(diskPath);
        const bsize = Number(s.bsize);
        const freeBytes = Number(s.bfree) * bsize;
        const totalBytes = Number(s.blocks) * bsize;
        if (Number.isFinite(freeBytes) && Number.isFinite(totalBytes) && totalBytes > 0) {
          disk = {
            path: diskPath,
            freeBytes,
            totalBytes,
            freePercent: (freeBytes / totalBytes) * 100,
          };
        }
      }
    } catch {
      disk = null;
    }

    return {
      dbPath: this.dbPath,
      dbMainBytes: this.fileSizeIfExists(this.dbPath),
      dbWalBytes: this.fileSizeIfExists(`${this.dbPath}-wal`),
      dbShmBytes: this.fileSizeIfExists(`${this.dbPath}-shm`),
      historicalRowCount: row?.c ?? 0,
      historicalOldestTimestamp: row?.mn ?? null,
      historicalNewestTimestamp: row?.mx ?? null,
      exportDir: this.exportDir,
      exportTotalBytes,
      exportFileCount,
      disk,
    };
  }

  /**
   * Delete historical rows with timestamp strictly before cutoffMs.
   * When mappingIds is non-empty, only those mappings are affected.
   * Prefer {@link pruneHistoricalDataBeforeTimestampBatch} for large tables so
   * the Node event loop is not blocked for minutes.
   */
  pruneHistoricalDataBeforeTimestamp(cutoffMs: number, mappingIds?: string[]): { deleted: number } {
    if (mappingIds && mappingIds.length > 0) {
      const ph = mappingIds.map(() => '?').join(',');
      const info = this.db
        .prepare(`DELETE FROM historical_data WHERE timestamp < ? AND mapping_id IN (${ph})`)
        .run(cutoffMs, ...mappingIds);
      return { deleted: Number(info.changes) };
    }
    const info = this.db.prepare(`DELETE FROM historical_data WHERE timestamp < ?`).run(cutoffMs);
    return { deleted: Number(info.changes) };
  }

  /**
   * Delete up to `limit` historical rows older than cutoffMs (one short transaction).
   * Call repeatedly (yielding between calls) for non-blocking retention.
   */
  pruneHistoricalDataBeforeTimestampBatch(
    cutoffMs: number,
    limit = 5000,
    mappingIds?: string[]
  ): { deleted: number } {
    const lim = Math.max(1, Math.min(50_000, Math.floor(limit)));
    if (mappingIds && mappingIds.length > 0) {
      const ph = mappingIds.map(() => '?').join(',');
      const info = this.db
        .prepare(
          `DELETE FROM historical_data WHERE rowid IN (
             SELECT rowid FROM historical_data
             WHERE timestamp < ? AND mapping_id IN (${ph})
             LIMIT ?
           )`
        )
        .run(cutoffMs, ...mappingIds, lim);
      return { deleted: Number(info.changes) };
    }
    const info = this.db
      .prepare(
        `DELETE FROM historical_data WHERE rowid IN (
           SELECT rowid FROM historical_data WHERE timestamp < ? LIMIT ?
         )`
      )
      .run(cutoffMs, lim);
    return { deleted: Number(info.changes) };
  }

  /** Reclaim SQLite file space after large deletes (exclusive; can be slow). */
  vacuumDatabase(): void {
    const log = getLogger();
    const started = Date.now();
    log.info('[data] VACUUM started (reclaim SQLite file space)');
    try {
      this.db.exec('VACUUM');
      const durationMs = Date.now() - started;
      log.info(`[data] VACUUM finished successfully in ${durationMs}ms`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error(`[data] VACUUM failed after ${Date.now() - started}ms:`, msg);
      throw e;
    }
  }

  /** Remove CSV/JSON exports in exportDir older than cutoffMs (by mtime). */
  pruneExportFilesOlderThan(cutoffMs: number): { deletedFiles: number; freedBytes: number } {
    if (!fs.existsSync(this.exportDir)) {
      return { deletedFiles: 0, freedBytes: 0 };
    }
    let deletedFiles = 0;
    let freedBytes = 0;
    for (const name of fs.readdirSync(this.exportDir)) {
      if (!name.startsWith('export_')) continue;
      const fp = path.join(this.exportDir, name);
      try {
        const st = fs.statSync(fp);
        if (st.mtimeMs < cutoffMs) {
          freedBytes += st.size;
          fs.unlinkSync(fp);
          deletedFiles++;
        }
      } catch {
        // ignore
      }
    }
    return { deletedFiles, freedBytes };
  }

  /** Pending SPARING retry queue rows (matches SparingService.getQueueDepth). */
  getSparingPendingQueueCount(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM sparing_queue WHERE status = 'pending'`)
      .get() as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  // Publisher operations
  getPublishers(): Publisher[] {
    const rows = this.db.prepare('SELECT * FROM publishers ORDER BY created_at DESC').all();
    return rows.map((row) => this.rowToPublisher(row as any));
  }

  getPublisherById(id: string): Publisher | undefined {
    const row = this.db.prepare('SELECT * FROM publishers WHERE id = ?').get(id);
    return row ? this.rowToPublisher(row as any) : undefined;
  }

  createPublisher(publisher: Partial<Publisher>): Publisher {
    const id = uuidv4();
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO publishers (
          id, name, type, enabled, auto_start, mode, json_format, custom_json_template,
          mqtt_broker, mqtt_port, mqtt_protocol, mqtt_topic, mqtt_qos, mqtt_username, 
          mqtt_password, mqtt_use_tls, http_url, http_method, http_headers, use_jwt, 
          jwt_token, jwt_header, buffer_size, buffer_flush_interval, retry_attempts, 
          retry_delay, mapping_ids, scheduled_enabled, scheduled_interval, scheduled_interval_unit,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        publisher.name,
        publisher.type,
        publisher.enabled ? 1 : 0,
        publisher.autoStart ? 1 : 0,
        publisher.mode,
        publisher.jsonFormat || 'simple',
        publisher.customJsonTemplate,
        publisher.mqttBroker,
        publisher.mqttPort,
        publisher.mqttProtocol,
        publisher.mqttTopic,
        publisher.mqttQos,
        publisher.mqttUsername,
        publisher.mqttPassword,
        publisher.mqttUseTls ? 1 : 0,
        publisher.httpUrl,
        publisher.httpMethod,
        JSON.stringify(publisher.httpHeaders),
        publisher.useJwt ? 1 : 0,
        publisher.jwtToken,
        publisher.jwtHeader,
        publisher.bufferSize,
        publisher.bufferFlushInterval,
        publisher.retryAttempts,
        publisher.retryDelay,
        JSON.stringify(publisher.mappingIds || []),
        publisher.scheduledEnabled ? 1 : 0,
        publisher.scheduledInterval,
        publisher.scheduledIntervalUnit,
        now,
        now
      );
    return {
      ...publisher,
      id,
      createdAt: now,
      updatedAt: now,
      autoStart: !!publisher.autoStart,
    } as Publisher;
  }

  updatePublisher(id: string, publisher: Partial<Publisher>): void {
    const updates: string[] = [];
    const values: any[] = [];
    Object.entries(publisher).forEach(([key, value]) => {
      if (key !== 'id' && key !== 'createdAt') {
        const snakeKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        if (key === 'httpHeaders' || key === 'mappingIds') {
          updates.push(`${snakeKey} = ?`);
          values.push(JSON.stringify(value));
        } else {
          updates.push(`${snakeKey} = ?`);
          if (typeof value === 'boolean') {
            values.push(value ? 1 : 0);
          } else {
            values.push(value);
          }
        }
      }
    });
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      values.push(Date.now());
      values.push(id);
      this.db.prepare(`UPDATE publishers SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }
  }

  deletePublisher(id: string): void {
    this.db.prepare('DELETE FROM publishers WHERE id = ?').run(id);
  }

  togglePublisher(id: string, enabled: boolean): void {
    this.db.prepare('UPDATE publishers SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, Date.now(), id);
  }

  // Buffer Queue operations
  enqueueBuffer(item: { publisherId: string; data: RealtimeData; timestamp: number; attempts: number; lastAttempt?: number; status: 'pending' | 'failed' | 'sent' }): void {
    const id = uuidv4();
    this.db
      .prepare(`
        INSERT INTO buffer_queue (id, publisher_id, data, timestamp, attempts, last_attempt, status)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, item.publisherId, JSON.stringify(item.data), item.timestamp, item.attempts, item.lastAttempt, item.status);
  }

  getPendingBufferItems(publisherId: string, limit: number): BufferItem[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM buffer_queue 
        WHERE publisher_id = ? AND status = 'pending'
        ORDER BY timestamp ASC
        LIMIT ?
      `)
      .all(publisherId, limit);
    return rows.map((row: any) => ({
      id: row.id,
      publisherId: row.publisher_id,
      data: JSON.parse(row.data),
      timestamp: row.timestamp,
      attempts: row.attempts,
      lastAttempt: row.last_attempt,
      status: row.status,
    }));
  }

  getPendingBufferItemsInWindow(publisherId: string, fromTimestamp: number, toTimestampExclusive: number, limit: number): BufferItem[] {
    const rows = this.db
      .prepare(
        `
        SELECT * FROM buffer_queue 
        WHERE publisher_id = ? AND status = 'pending' AND timestamp >= ? AND timestamp < ?
        ORDER BY timestamp ASC
        LIMIT ?
      `
      )
      .all(publisherId, fromTimestamp, toTimestampExclusive, limit);
    return rows.map((row: any) => ({
      id: row.id,
      publisherId: row.publisher_id,
      data: JSON.parse(row.data),
      timestamp: row.timestamp,
      attempts: row.attempts,
      lastAttempt: row.last_attempt,
      status: row.status,
    }));
  }

  /** Keep at most `maxItems` pending rows for a publisher, dropping the oldest. Returns rows deleted. */
  trimPendingBufferItems(publisherId: string, maxItems: number): number {
    const info = this.db
      .prepare(
        `
        DELETE FROM buffer_queue
        WHERE id IN (
          SELECT id FROM buffer_queue
          WHERE publisher_id = ? AND status = 'pending'
          ORDER BY timestamp DESC
          LIMIT -1 OFFSET ?
        )
      `
      )
      .run(publisherId, Math.max(0, Math.floor(maxItems)));
    return info.changes as number;
  }

  updateBufferItemStatus(id: string, status: 'pending' | 'failed' | 'sent', attempts: number): void {
    this.db.prepare('UPDATE buffer_queue SET status = ?, attempts = ?, last_attempt = ? WHERE id = ?').run(status, attempts, Date.now(), id);
  }

  deleteBufferItem(id: string): void {
    this.db.prepare('DELETE FROM buffer_queue WHERE id = ?').run(id);
  }

  /**
   * Mark all pending buffer items as 'sent' for a publisher up to a given timestamp.
   * Returns the number of items updated.
   */
  markBufferItemsSentUpTo(publisherId: string, upToTimestamp: number): number {
    const stmt = this.db.prepare(`
      DELETE FROM buffer_queue
      WHERE publisher_id = ? AND status = 'pending' AND timestamp <= ?
    `);
    const info = stmt.run(publisherId, upToTimestamp);
    return info.changes as number;
  }

  markBufferItemsSentInRange(publisherId: string, fromTimestamp: number, toTimestampExclusive: number): number {
    const stmt = this.db.prepare(`
      DELETE FROM buffer_queue
      WHERE publisher_id = ? AND status = 'pending' AND timestamp >= ? AND timestamp < ?
    `);
    const info = stmt.run(publisherId, fromTimestamp, toTimestampExclusive);
    return info.changes as number;
  }

  /** Remove old buffer rows (sent/failed leftovers) so buffer_queue cannot grow unboundedly. */
  pruneBufferQueueBeforeTimestamp(cutoffMs: number): { deleted: number } {
    const info = this.db
      .prepare(`DELETE FROM buffer_queue WHERE timestamp < ? AND status IN ('sent', 'failed')`)
      .run(cutoffMs);
    return { deleted: info.changes as number };
  }

  /** Remove old SPARING send logs from SQLite (file logs are cleaned separately). */
  pruneSparingLogsBeforeTimestamp(cutoffMs: number): { deleted: number } {
    const info = this.db.prepare(`DELETE FROM sparing_logs WHERE timestamp < ?`).run(cutoffMs);
    return { deleted: info.changes as number };
  }

  /** Remove old completed SPARING queue rows. */
  pruneSparingQueueSentBeforeTimestamp(cutoffMs: number): { deleted: number } {
    const info = this.db
      .prepare(`DELETE FROM sparing_queue WHERE status = 'sent' AND COALESCE(sent_at, created_at) < ?`)
      .run(cutoffMs);
    return { deleted: info.changes as number };
  }

  getScheduledPublishCursor(publisherId: string): number | undefined {
    const raw = this.getSystemConfig(`scheduledCursor:${publisherId}`);
    if (!raw) return undefined;
    const n = Number(raw);
    // 0 is a valid cursor (epoch-aligned window boundary)
    if (!Number.isFinite(n) || n < 0) return undefined;
    return Math.floor(n);
  }

  setScheduledPublishCursor(publisherId: string, cursorTimestamp: number): void {
    this.setSystemConfig(`scheduledCursor:${publisherId}`, String(Math.floor(cursorTimestamp)));
  }

  // Helper methods
  private rowToModbusDevice(row: any): ModbusDevice {
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      enabled: row.enabled === 1,
      autoStart: row.auto_start === 1,
      host: row.host,
      port: row.port,
      serialPort: row.serial_port,
      baudRate: row.baud_rate,
      dataBits: row.data_bits,
      stopBits: row.stop_bits,
      parity: row.parity,
      slaveId: row.slave_id,
      pollInterval: row.poll_interval,
      recordInterval: row.record_interval || 5000,
      timeout: row.timeout,
      retryAttempts: row.retry_attempts,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToModbusRegister(row: any): ModbusRegister {
    return {
      id: row.id,
      deviceId: row.device_id,
      name: row.name,
      functionCode: row.function_code,
      address: row.address,
      quantity: row.quantity,
      dataType: row.data_type,
      byteOrder: row.byte_order,
      wordOrder: row.word_order,
      scaleFactor: row.scale_factor,
      offset: row.offset,
      unit: row.unit,
    };
  }

  private rowToMqttDevice(row: any): MqttDevice {
    return {
      id: row.id,
      name: row.name,
      enabled: row.enabled === 1,
      autoStart: row.auto_start === 1,
      broker: row.broker,
      port: row.port,
      protocol: row.protocol,
      clientId: row.client_id,
      username: row.username,
      password: row.password,
      qos: row.qos,
      topics: JSON.parse(row.topics),
      useTls: row.use_tls === 1,
      tlsCert: row.tls_cert,
      tlsKey: row.tls_key,
      tlsCa: row.tls_ca,
      rejectUnauthorized: row.reject_unauthorized === 1,
      keepAlive: row.keep_alive,
      reconnectPeriod: row.reconnect_period,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToMqttBrokerConfig(row: any): MqttBrokerConfig {
    return {
      id: row.id,
      name: row.name,
      enabled: row.enabled === 1,
      autoStart: row.auto_start === 1,
      port: row.port,
      wsPort: row.ws_port,
      allowAnonymous: row.allow_anonymous === 1,
      username: row.username,
      password: row.password,
      useTls: row.use_tls === 1,
      tlsCert: row.tls_cert,
      tlsKey: row.tls_key,
      tlsCa: row.tls_ca,
      maxConnections: row.max_connections,
      retainedMessages: row.retained_messages === 1,
      persistenceEnabled: row.persistence_enabled === 1,
      logLevel: row.log_level,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToParameterMapping(row: any): ParameterMapping {
    return {
      id: row.id,
      name: row.name,
      parameterId: row.parameter_id,
      description: row.description,
      sourceType: row.source_type,
      sourceDeviceId: row.source_device_id,
      registerId: row.register_id,
      topic: row.topic,
      jsonPath: row.json_path,
      mappedName: row.mapped_name,
      unit: row.unit,
      dataType: row.data_type,
      inputFormat: row.input_format,
      inputTimezone: row.input_timezone,
      outputFormat: row.output_format,
      outputTimezone: row.output_timezone,
      transformExpression: row.transform_expression,
      storeHistory: row.store_history === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToPublisher(row: any): Publisher {
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      enabled: row.enabled === 1,
      autoStart: row.auto_start === 1,
      mode: row.mode,
      jsonFormat: row.json_format || 'simple',
      customJsonTemplate: row.custom_json_template,
      mqttBroker: row.mqtt_broker,
      mqttPort: row.mqtt_port,
      mqttProtocol: row.mqtt_protocol,
      mqttTopic: row.mqtt_topic,
      mqttQos: row.mqtt_qos,
      mqttUsername: row.mqtt_username,
      mqttPassword: row.mqtt_password,
      mqttUseTls: row.mqtt_use_tls === 1,
      httpUrl: row.http_url,
      httpMethod: row.http_method,
      httpHeaders: row.http_headers ? JSON.parse(row.http_headers) : undefined,
      useJwt: row.use_jwt === 1,
      jwtToken: row.jwt_token,
      jwtHeader: row.jwt_header,
      bufferSize: row.buffer_size,
      bufferFlushInterval: row.buffer_flush_interval,
      retryAttempts: row.retry_attempts,
      retryDelay: row.retry_delay,
      mappingIds: JSON.parse(row.mapping_ids),
      scheduledEnabled: Number(row.scheduled_enabled ?? 0) === 1,
      scheduledInterval: row.scheduled_interval,
      scheduledIntervalUnit: row.scheduled_interval_unit as 'seconds' | 'minutes' | 'hours' | undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToThresholdPublishRule(row: any): ThresholdPublishRule {
    return {
      id: row.id,
      name: row.name,
      enabled: row.enabled === 1,
      httpUrl: row.http_url,
      httpMethod: (row.http_method || 'POST') as 'POST' | 'PUT',
      httpHeaders: row.http_headers ? JSON.parse(row.http_headers) : undefined,
      useJwt: row.use_jwt === 1,
      jwtToken: row.jwt_token,
      jwtHeader: row.jwt_header,
      jsonFormat: row.json_format || 'simple',
      customJsonTemplate: row.custom_json_template,
      watchedMappings: row.watched_mappings ? JSON.parse(row.watched_mappings) : [],
      watchedDevices: row.watched_devices != null && row.watched_devices !== '' ? JSON.parse(row.watched_devices) : [],
      snapshotMappingIds: row.snapshot_mapping_ids ? JSON.parse(row.snapshot_mapping_ids) : [],
      cooldownSeconds: row.cooldown_seconds || 0,
      reTriggerMode: row.re_trigger_mode || undefined,
      reTriggerIntervalSeconds: row.re_trigger_interval_seconds ?? undefined,
      lastTriggeredAt: row.last_triggered_at ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // System Configuration
  getSystemConfig(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM system_config WHERE key = ?').get(key);
    return row ? (row as any).value : undefined;
  }

  setSystemConfig(key: string, value: string): void {
    const existing = this.db.prepare('SELECT id FROM system_config WHERE key = ?').get(key);
    const now = Date.now();
    if (existing) {
      this.db.prepare('UPDATE system_config SET value = ?, updated_at = ? WHERE key = ?').run(value, now, key);
    } else {
      const id = uuidv4();
      this.db.prepare('INSERT INTO system_config (id, key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, key, value, now, now);
    }
  }

  getClientId(): string {
    return this.getSystemConfig('clientId') || '';
  }

  setClientId(clientId: string): void {
    this.setSystemConfig('clientId', clientId);
  }

  getSystemTimestampInterval(): number {
    const raw = this.getSystemConfig('systemTimestampInterval');
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return 60;
    }
    return Math.floor(parsed);
  }

  setSystemTimestampInterval(seconds: number): void {
    const safe = Math.max(1, Math.floor(seconds));
    this.setSystemConfig('systemTimestampInterval', String(safe));
  }

  getReadOnlyToken(): string {
    const existing = this.getSystemConfig('readOnlyToken');
    if (existing && existing.trim().length > 0) return existing.trim();
    const token = crypto.randomBytes(24).toString('base64url');
    this.setSystemConfig('readOnlyToken', token);
    return token;
  }

  regenerateReadOnlyToken(): string {
    const token = crypto.randomBytes(24).toString('base64url');
    this.setSystemConfig('readOnlyToken', token);
    return token;
  }

  getEmailNotificationSettings(): {
    id: string;
    smtpHost: string;
    smtpPort: number;
    smtpSecure: boolean;
    smtpUser: string;
    smtpPassword: string;
    fromAddress: string;
    toAddresses: string;
    scheduleEnabled: boolean;
    scheduleTime: string;
    scheduleIncludeSparing: boolean;
    scheduleIncludeAppLog: boolean;
    scheduleOnlyIfActivity: boolean;
    triggerSparingFailure: boolean;
    triggerCooldownMinutes: number;
    lastScheduledRunDate: string | null;
    lastTriggerSentAt: number | null;
    updatedAt: number;
  } {
    const row = this.db.prepare('SELECT * FROM email_notification_settings WHERE id = ?').get('default') as any;
    if (!row) {
      return {
        id: 'default',
        smtpHost: '',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: '',
        smtpPassword: '',
        fromAddress: '',
        toAddresses: '',
        scheduleEnabled: false,
        scheduleTime: '08:00',
        scheduleIncludeSparing: true,
        scheduleIncludeAppLog: false,
        scheduleOnlyIfActivity: false,
        triggerSparingFailure: true,
        triggerCooldownMinutes: 60,
        lastScheduledRunDate: null,
        lastTriggerSentAt: null,
        updatedAt: 0,
      };
    }
    return {
      id: row.id,
      smtpHost: row.smtp_host || '',
      smtpPort: row.smtp_port ?? 587,
      smtpSecure: Boolean(row.smtp_secure),
      smtpUser: row.smtp_user || '',
      smtpPassword: row.smtp_password || '',
      fromAddress: row.from_address || '',
      toAddresses: row.to_addresses || '',
      scheduleEnabled: Boolean(row.schedule_enabled),
      scheduleTime: row.schedule_time || '08:00',
      scheduleIncludeSparing: Boolean(row.schedule_include_sparing),
      scheduleIncludeAppLog: Boolean(row.schedule_include_app_log),
      scheduleOnlyIfActivity: Boolean(row.schedule_only_if_activity),
      triggerSparingFailure: Boolean(row.trigger_sparing_failure),
      triggerCooldownMinutes: Math.max(1, row.trigger_cooldown_minutes ?? 60),
      lastScheduledRunDate: row.last_scheduled_run_date || null,
      lastTriggerSentAt: row.last_trigger_sent_at ?? null,
      updatedAt: row.updated_at ?? 0,
    };
  }

  upsertEmailNotificationSettings(updates: {
    smtpHost?: string;
    smtpPort?: number;
    smtpSecure?: boolean;
    smtpUser?: string;
    smtpPassword?: string | null;
    fromAddress?: string;
    toAddresses?: string;
    scheduleEnabled?: boolean;
    scheduleTime?: string;
    scheduleIncludeSparing?: boolean;
    scheduleIncludeAppLog?: boolean;
    scheduleOnlyIfActivity?: boolean;
    triggerSparingFailure?: boolean;
    triggerCooldownMinutes?: number;
  }): void {
    const cur = this.getEmailNotificationSettings();
    const pass =
      updates.smtpPassword === undefined || updates.smtpPassword === ''
        ? cur.smtpPassword
        : updates.smtpPassword;
    const now = Date.now();
    const s = {
      smtpHost: updates.smtpHost !== undefined ? updates.smtpHost : cur.smtpHost,
      smtpPort: updates.smtpPort !== undefined ? updates.smtpPort : cur.smtpPort,
      smtpSecure: updates.smtpSecure !== undefined ? updates.smtpSecure : cur.smtpSecure,
      smtpUser: updates.smtpUser !== undefined ? updates.smtpUser : cur.smtpUser,
      smtpPassword: pass,
      fromAddress: updates.fromAddress !== undefined ? updates.fromAddress : cur.fromAddress,
      toAddresses: updates.toAddresses !== undefined ? updates.toAddresses : cur.toAddresses,
      scheduleEnabled: updates.scheduleEnabled !== undefined ? updates.scheduleEnabled : cur.scheduleEnabled,
      scheduleTime: updates.scheduleTime !== undefined ? updates.scheduleTime : cur.scheduleTime,
      scheduleIncludeSparing:
        updates.scheduleIncludeSparing !== undefined ? updates.scheduleIncludeSparing : cur.scheduleIncludeSparing,
      scheduleIncludeAppLog:
        updates.scheduleIncludeAppLog !== undefined ? updates.scheduleIncludeAppLog : cur.scheduleIncludeAppLog,
      scheduleOnlyIfActivity:
        updates.scheduleOnlyIfActivity !== undefined ? updates.scheduleOnlyIfActivity : cur.scheduleOnlyIfActivity,
      triggerSparingFailure:
        updates.triggerSparingFailure !== undefined ? updates.triggerSparingFailure : cur.triggerSparingFailure,
      triggerCooldownMinutes:
        updates.triggerCooldownMinutes !== undefined
          ? Math.max(1, updates.triggerCooldownMinutes)
          : cur.triggerCooldownMinutes,
    };
    this.db
      .prepare(
        `UPDATE email_notification_settings SET
          smtp_host = ?, smtp_port = ?, smtp_secure = ?, smtp_user = ?, smtp_password = ?,
          from_address = ?, to_addresses = ?, schedule_enabled = ?, schedule_time = ?,
          schedule_include_sparing = ?, schedule_include_app_log = ?, schedule_only_if_activity = ?,
          trigger_sparing_failure = ?, trigger_cooldown_minutes = ?, updated_at = ?
        WHERE id = 'default'`
      )
      .run(
        s.smtpHost || null,
        s.smtpPort,
        s.smtpSecure ? 1 : 0,
        s.smtpUser || null,
        s.smtpPassword || null,
        s.fromAddress || null,
        s.toAddresses || null,
        s.scheduleEnabled ? 1 : 0,
        s.scheduleTime,
        s.scheduleIncludeSparing ? 1 : 0,
        s.scheduleIncludeAppLog ? 1 : 0,
        s.scheduleOnlyIfActivity ? 1 : 0,
        s.triggerSparingFailure ? 1 : 0,
        s.triggerCooldownMinutes,
        now
      );
  }

  setEmailLastScheduledRunDate(date: string): void {
    this.db
      .prepare('UPDATE email_notification_settings SET last_scheduled_run_date = ? WHERE id = ?')
      .run(date, 'default');
  }

  setEmailLastTriggerSent(at: number): void {
    this.db
      .prepare('UPDATE email_notification_settings SET last_trigger_sent_at = ? WHERE id = ?')
      .run(at, 'default');
  }

  getWhatsAppNotificationSettings(): {
    id: string;
    enabled: boolean;
    apiBaseUrl: string;
    token: string;
    secretKey: string;
    phoneNumbers: string;
    notifyThresholdAlerts: boolean;
    notifyAdvancedAlerts: boolean;
    notifyDiskLow: boolean;
    notifyConnectivityRecovery: boolean;
    notifySparingResponse: boolean;
    diskFreePercentThreshold: number;
    cooldownMinutes: number;
    lastThresholdSentAt: number | null;
    lastAdvancedSentAt: number | null;
    lastDiskAlertAt: number | null;
    lastConnectivitySentAt: number | null;
    lastSparingResponseSentAt: number | null;
    updatedAt: number;
  } {
    const row = this.db.prepare('SELECT * FROM whatsapp_notification_settings WHERE id = ?').get('default') as any;
    if (!row) {
      return {
        id: 'default',
        enabled: false,
        apiBaseUrl: 'https://jogja.wablas.com',
        token: '',
        secretKey: '',
        phoneNumbers: '',
        notifyThresholdAlerts: true,
        notifyAdvancedAlerts: true,
        notifyDiskLow: true,
        notifyConnectivityRecovery: true,
        notifySparingResponse: true,
        diskFreePercentThreshold: 10,
        cooldownMinutes: 30,
        lastThresholdSentAt: null,
        lastAdvancedSentAt: null,
        lastDiskAlertAt: null,
        lastConnectivitySentAt: null,
        lastSparingResponseSentAt: null,
        updatedAt: 0,
      };
    }
    return {
      id: row.id,
      enabled: Boolean(row.enabled),
      apiBaseUrl: row.api_base_url || 'https://jogja.wablas.com',
      token: row.token || '',
      secretKey: row.secret_key || '',
      phoneNumbers: row.phone_numbers || '',
      notifyThresholdAlerts: row.notify_threshold_alerts == null ? true : Boolean(row.notify_threshold_alerts),
      notifyAdvancedAlerts: row.notify_advanced_alerts == null ? true : Boolean(row.notify_advanced_alerts),
      notifyDiskLow: row.notify_disk_low == null ? true : Boolean(row.notify_disk_low),
      notifyConnectivityRecovery:
        row.notify_connectivity_recovery == null ? true : Boolean(row.notify_connectivity_recovery),
      notifySparingResponse:
        row.notify_sparing_response == null ? true : Boolean(row.notify_sparing_response),
      diskFreePercentThreshold:
        typeof row.disk_free_percent_threshold === 'number' ? row.disk_free_percent_threshold : 10,
      cooldownMinutes: Math.max(1, row.cooldown_minutes ?? 30),
      lastThresholdSentAt: row.last_threshold_sent_at ?? null,
      lastAdvancedSentAt: row.last_advanced_sent_at ?? null,
      lastDiskAlertAt: row.last_disk_alert_at ?? null,
      lastConnectivitySentAt: row.last_connectivity_sent_at ?? null,
      lastSparingResponseSentAt: row.last_sparing_response_sent_at ?? null,
      updatedAt: row.updated_at ?? 0,
    };
  }

  upsertWhatsAppNotificationSettings(updates: {
    enabled?: boolean;
    apiBaseUrl?: string;
    token?: string;
    secretKey?: string | null;
    phoneNumbers?: string;
    notifyThresholdAlerts?: boolean;
    notifyAdvancedAlerts?: boolean;
    notifyDiskLow?: boolean;
    notifyConnectivityRecovery?: boolean;
    notifySparingResponse?: boolean;
    diskFreePercentThreshold?: number;
    cooldownMinutes?: number;
  }): void {
    const cur = this.getWhatsAppNotificationSettings();
    const secret =
      updates.secretKey === undefined || updates.secretKey === ''
        ? cur.secretKey
        : updates.secretKey;
    const now = Date.now();
    const s = {
      enabled: updates.enabled !== undefined ? updates.enabled : cur.enabled,
      apiBaseUrl: updates.apiBaseUrl !== undefined ? updates.apiBaseUrl : cur.apiBaseUrl,
      token: updates.token !== undefined ? updates.token : cur.token,
      secretKey: secret,
      phoneNumbers: updates.phoneNumbers !== undefined ? updates.phoneNumbers : cur.phoneNumbers,
      notifyThresholdAlerts:
        updates.notifyThresholdAlerts !== undefined ? updates.notifyThresholdAlerts : cur.notifyThresholdAlerts,
      notifyAdvancedAlerts:
        updates.notifyAdvancedAlerts !== undefined ? updates.notifyAdvancedAlerts : cur.notifyAdvancedAlerts,
      notifyDiskLow: updates.notifyDiskLow !== undefined ? updates.notifyDiskLow : cur.notifyDiskLow,
      notifyConnectivityRecovery:
        updates.notifyConnectivityRecovery !== undefined
          ? updates.notifyConnectivityRecovery
          : cur.notifyConnectivityRecovery,
      notifySparingResponse:
        updates.notifySparingResponse !== undefined
          ? updates.notifySparingResponse
          : cur.notifySparingResponse,
      diskFreePercentThreshold:
        updates.diskFreePercentThreshold !== undefined
          ? Math.max(0, Math.min(100, updates.diskFreePercentThreshold))
          : cur.diskFreePercentThreshold,
      cooldownMinutes:
        updates.cooldownMinutes !== undefined
          ? Math.max(1, updates.cooldownMinutes)
          : cur.cooldownMinutes,
    };
    this.db
      .prepare(
        `UPDATE whatsapp_notification_settings SET
          enabled = ?, api_base_url = ?, token = ?, secret_key = ?, phone_numbers = ?,
          notify_threshold_alerts = ?, notify_advanced_alerts = ?, notify_disk_low = ?,
          notify_connectivity_recovery = ?, notify_sparing_response = ?,
          disk_free_percent_threshold = ?, cooldown_minutes = ?, updated_at = ?
        WHERE id = 'default'`
      )
      .run(
        s.enabled ? 1 : 0,
        s.apiBaseUrl || 'https://jogja.wablas.com',
        s.token || null,
        s.secretKey || null,
        s.phoneNumbers || null,
        s.notifyThresholdAlerts ? 1 : 0,
        s.notifyAdvancedAlerts ? 1 : 0,
        s.notifyDiskLow ? 1 : 0,
        s.notifyConnectivityRecovery ? 1 : 0,
        s.notifySparingResponse ? 1 : 0,
        s.diskFreePercentThreshold,
        s.cooldownMinutes,
        now
      );
  }

  setWhatsAppLastSent(
    kind: 'threshold' | 'advanced' | 'disk' | 'connectivity' | 'sparing',
    at: number
  ): void {
    const col =
      kind === 'threshold'
        ? 'last_threshold_sent_at'
        : kind === 'advanced'
          ? 'last_advanced_sent_at'
          : kind === 'disk'
            ? 'last_disk_alert_at'
            : kind === 'connectivity'
              ? 'last_connectivity_sent_at'
              : 'last_sparing_response_sent_at';
    this.db
      .prepare(`UPDATE whatsapp_notification_settings SET ${col} = ? WHERE id = ?`)
      .run(at, 'default');
  }

  close(): void {
    this.db.close();
  }
}

