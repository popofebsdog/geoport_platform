import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';

// 導入模型 (確保模型被註冊到 Sequelize)
import './models/Project.js';
import './models/Report.js';
import './models/DataFile.js';

// 導入路由
import projectRoutes from './routes/projects.js';
import dataRoutes from './routes/data.js';
import dataFileRoutes from './routes/dataFileRoutes.js';
import reportRoutes from './routes/reports.js';
import authRoutes from './routes/auth.js';
import temporalDataRoutes from './routes/temporalData.js';
import temporalDataParserRoutes from './routes/temporalDataParser.js';
import temporalDataChartRoutes from './routes/temporalDataChart.js';
import temporalDataEnhancedRoutes from './routes/temporalDataEnhanced.js';
import disasterPointsRoutes from './routes/disasterPoints.js';
import parentProjectRoutes from './routes/parentProjects.js';
import childProjectRoutes from './routes/childProjects.js';
import warningRegionsRoutes from './routes/warningRegions.js';
import spatialLayersRoutes from './routes/spatialLayers.js';
import adminRoutes from './routes/admin.js';
import gisRoutes from './routes/gis.js';
import gisAssistantRoutes from './routes/gisAssistant.js';
import { createWarningManagementRouter } from './routes/warningManagement.js';
import warningManagedLayers from './routes/warningManagedLayers.js';
import { getMonitoring, trialSettings, testSource, startWarningMonitoring } from './services/warningMonitoringService.js';
import { damanLight } from './services/warningDamanLight.js';

// 導入中間件
import { errorHandler } from './middleware/errorHandler.js';
import { notFound } from './middleware/notFound.js';
import { requestLogger } from './middleware/requestLogger.js';

// 導入資料庫配置
import { testConnection, testPoolConnection } from './config/database.js';
import { logStartupReport } from './config/envReport.js';
import { getDeepHealth } from './services/healthService.js';
import { ensureLocalStorageRoots, storageConfig } from './services/storageService.js';
import { installConsoleBridge, logger } from './utils/logger.js';
import { parseTrustProxy } from './config/trustProxy.js';
import { requireDataAccount, requireStoredAsset } from './middleware/privateDataAccess.js';
import { projectPublications, sharedProject, projectAssets } from './routes/projectPublications.js';

// 載入環境變數
dotenv.config();
installConsoleBridge();

const log = logger.child('server');

const app = express();
const PORT = process.env.PORT || 3001;
const isProduction = process.env.NODE_ENV === 'production';
const unsafeJwtSecrets = new Set([
  'your-super-secret-jwt-key-here',
  'replace-with-strong-random-secret',
  'dummy-secret'
]);

if (isProduction && (!process.env.JWT_SECRET || unsafeJwtSecrets.has(process.env.JWT_SECRET))) {
  throw new Error('JWT_SECRET must be set to a strong value in production');
}

const defaultDevOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:5175',
  'http://localhost:5176',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:5174',
  'http://127.0.0.1:5175',
  'http://127.0.0.1:5176',
  'http://localhost:3000'
];

const allowedOrigins = (process.env.ALLOWED_ORIGINS || process.env.FRONTEND_URL || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);

// 中間件
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY, isProduction));
app.use(requestLogger());

app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));
app.use(cors({
  origin: (origin, callback) => {
    const origins = allowedOrigins.length > 0 ? allowedOrigins : defaultDevOrigins;
    if (!origin || origins.includes(origin)) return callback(null, true);
    return callback(new Error(`CORS origin not allowed: ${origin}`));
  },
  credentials: true
}));
app.use('/api/gis', gisRoutes);
app.use('/api/gis-assistant', gisAssistantRoutes);
app.use('/api/warning-management', (_req, res, next) => process.env.WARNING_MANAGEMENT_ENABLED === 'false'
  ? res.status(404).json({ success: false, message: '新版預警管理已停用' }) : next());
app.use('/api/warning-management/regions/:regionId/layers', warningManagedLayers);
app.use('/api/warning-management', createWarningManagementRouter({ getMonitoring, trialSettings, damanLight,
  testSource: (regionId, { kind, source }) => testSource(regionId, kind, source) }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// 靜態文件服務（local storage adapter）
app.use(storageConfig.uploadsPublicPath, requireStoredAsset, (req, res, next) => {
  // 為 TIF 檔案設置正確的 MIME 類型
  if (req.path.toLowerCase().endsWith('.tif') || req.path.toLowerCase().endsWith('.tiff')) {
    res.header('Content-Type', 'image/tiff');
  }
  next();
}, express.static(storageConfig.uploadsRoot, { index: false, redirect: false }));

app.use(storageConfig.dataPublicPath, requireStoredAsset, express.static(storageConfig.dataRoot, { index: false, redirect: false }));

app.use('/api/shared-project', sharedProject);
app.use([
  '/api/projects', '/api/parent-projects', '/api/child-projects', '/api/data', '/api/data-files',
  '/api/reports', '/api/temporal-data', '/api/temporal-data-enhanced', '/api/disaster-points',
  '/api/warning-regions', '/api/spatial', '/api/admin', '/api/health/deep',
  '/api/project-publications', '/api/project-assets'
], requireDataAccount);
app.use('/api/project-publications', projectPublications);
app.use('/api/project-assets', projectAssets);

// API 路由
app.use('/api/auth', authRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/parent-projects', parentProjectRoutes);
app.use('/api/child-projects', childProjectRoutes);
app.use('/api/data', dataRoutes);
app.use('/api/data-files', dataFileRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api', temporalDataRoutes);
app.use('/api/temporal-data', temporalDataParserRoutes);
app.use('/api/temporal-data', temporalDataChartRoutes);
app.use('/api/temporal-data-enhanced', temporalDataEnhancedRoutes);
app.use('/api/disaster-points', disasterPointsRoutes);
app.use('/api/warning-regions', warningRegionsRoutes);
app.use('/api/spatial', spatialLayersRoutes);
app.use('/api/admin', adminRoutes);

// 健康檢查端點
app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    environment: process.env.NODE_ENV || 'development'
  });
});

app.get('/api/health/deep', async (req, res) => {
  const health = await getDeepHealth();
  const statusCode = health.status === 'error' ? 503 : 200;
  res.status(statusCode).json(health);
});

app.get('/api/ready', async (req, res, next) => {
  try {
    const health = await getDeepHealth();
    const components = Object.fromEntries(Object.entries(health.components).map(([name, component]) => [name, { status: component.status }]));
    return res.status(health.status === 'ok' ? 200 : 503).json({ status: health.status, components });
  } catch (error) { next(error); }
});

// 錯誤處理中間件
app.use(notFound);
app.use(errorHandler);

// 啟動服務器
if (process.env.NODE_ENV !== 'test') app.listen(PORT, async () => {
  log.info('GeoPort backend server started', {
    port: PORT,
    url: `http://localhost:${PORT}`,
    healthUrl: `http://localhost:${PORT}/api/health`,
    deepHealthUrl: `http://localhost:${PORT}/api/health/deep`,
    environment: process.env.NODE_ENV || 'development'
  });
  logStartupReport();
  
  // 測試資料庫連接
  try {
    await ensureLocalStorageRoots();
    await testConnection();
    await testPoolConnection();
    if (process.env.WARNING_MANAGEMENT_ENABLED !== 'false') {
      const tables = await sequelizeWarningTables();
      if (tables) startWarningMonitoring();
      else log.warn('Warning management schema is not installed; collection remains stopped');
    }
  } catch (error) {
    log.error('Database startup check failed', error);
  }
});

process.on('unhandledRejection', (reason) => {
  log.error('Unhandled promise rejection', reason instanceof Error ? reason : { reason });
});

process.on('uncaughtException', (error) => {
  log.fatal('Uncaught exception', error);
});

export default app;

async function sequelizeWarningTables() {
  const { sequelize } = await import('./config/database.js');
  const tables = await sequelize.getQueryInterface().showAllTables();
  return ['warning_region_settings', 'warning_region_setting_versions', 'warning_monitoring_states', 'warning_monitoring_runs',
    'warning_managed_layers', 'warning_managed_layer_versions'].every(table => tables.includes(table));
}
