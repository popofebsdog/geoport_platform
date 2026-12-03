import { test, expect } from '@jest/globals';

const service = await import('../src/services/warningSettingsService.js');

test('匯出設定驗證與獨立預設草稿', () => {
  expect(service.validateWarningConfig).toEqual(expect.any(Function));
  expect(service.defaultWarningConfig).toEqual(expect.any(Function));
  const config = service.defaultWarningConfig();
  expect(service.validateWarningConfig(config)).toEqual(config);
  for (const kind of ['rainfall', 'earthquake', 'microseismic']) {
    expect(config.rules[kind].enabled).toBe(false);
    expect(config.sources[kind].enabled).toBe(false);
    expect(config.sources[kind].credentialEnv).toBe('');
  }
  expect(config.rules.rainfall.yellow).toBeNull();
  expect(config.rules.earthquake.red).toBeNull();
  config.rules.rainfall.enabled = true;
  expect(service.defaultWarningConfig().rules.rainfall.enabled).toBe(false);
});

test('只從舊設定複製無憑證端點，不複製密碼或啟用狀態', () => {
  const config = service.defaultWarningConfig({
    rainfall: { endpoint: 'https://rain.example/data', enabled: true, token: '秘密', credentialEnv: 'SECRET' },
    earthquake: { endpoint: 'https://user:secret@quake.example/data' },
    microseismic: { endpoint: 'https://micro.example/data?api_key=secret' }
  });
  expect(config.sources.rainfall.endpoint).toBe('https://rain.example/data');
  expect(config.sources.rainfall.enabled).toBe(false);
  expect(config.sources.earthquake.endpoint).toBe('');
  expect(config.sources.microseismic.endpoint).toBe('');
  expect(JSON.stringify(config)).not.toContain('秘密');
});

test('完整有效設定回傳副本，不改動輸入', () => {
  const config = service.defaultWarningConfig();
  config.rules.rainfall = { ...config.rules.rainfall, enabled: true, yellow: 50, red: 100 };
  config.sources.rainfall = { ...config.sources.rainfall, enabled: true, endpoint: 'https://rain.example', credentialEnv: 'WARNING_SOURCE_TOKEN_RAIN', latitude: 24, longitude: 121 };
  const result = service.validateWarningConfig(config);
  expect(result).toEqual(config);
  expect(result).not.toBe(config);
});

test('深拷貝後的合法設定仍可再次驗證', () => {
  const config = structuredClone(service.defaultWarningConfig());
  expect(service.validateWarningConfig(config)).toEqual(config);
});

test.each([
  ['未知頂層欄位', c => { c.runtimePath = '/private'; }],
  ['未知規則欄位', c => { c.rules.rainfall.code = 'script'; }],
  ['未知來源欄位', c => { c.sources.rainfall.token = '秘密'; }],
  ['漏掉來源', c => { delete c.sources.rainfall; }],
  ['字串布林', c => { c.rules.rainfall.enabled = 'false'; }],
  ['非有限數', c => { c.rules.rainfall.yellow = Infinity; }],
  ['非數字', c => { c.rules.rainfall.red = '10'; }],
  ['錯誤門檻順序', c => { c.rules.rainfall.yellow = 20; c.rules.rainfall.red = 20; }],
  ['啟用卻無門檻', c => { c.rules.earthquake.enabled = true; }],
  ['負門檻', c => { c.rules.earthquake.yellow = -1; }],
  ['錯誤雨量指標', c => { c.rules.rainfall.metric = 'pga'; }],
  ['錯誤地震指標', c => { c.rules.earthquake.metric = 'hourly'; }],
  ['時間窗過大', c => { c.rules.rainfall.windowHours = 169; }],
  ['非整數時間窗', c => { c.rules.rainfall.windowHours = 1.5; }],
  ['持續秒數過大', c => { c.rules.microseismic.triggerSeconds = 86401; }],
  ['恢復秒數為負', c => { c.rules.rainfall.recoverySeconds = -1; }],
  ['輪詢太快', c => { c.sources.rainfall.pollSeconds = 29; }],
  ['資料時效短於輪詢', c => { c.sources.rainfall.staleSeconds = 1; }],
  ['資料時效過長', c => { c.sources.rainfall.staleSeconds = 604801; }],
  ['任意環境憑證', c => { c.sources.rainfall.credentialEnv = 'DB_PASSWORD'; }],
  ['過長環境憑證名稱', c => { c.sources.rainfall.credentialEnv = `WARNING_SOURCE_TOKEN_${'A'.repeat(101)}`; }],
  ['不安全協定', c => { c.sources.rainfall.endpoint = 'file:///private'; }],
  ['網址內含帳密', c => { c.sources.rainfall.endpoint = 'https://user:secret@rain.example/'; }],
  ['網址內含秘密參數', c => { c.sources.rainfall.endpoint = 'https://rain.example/?token=secret'; }],
  ['來源含任意路徑', c => { c.sources.rainfall.endpoint = 'https://rain.example/data'; }],
  ['啟用但無端點', c => { c.sources.rainfall.enabled = true; }],
  ['緯度越界', c => { c.sources.rainfall.latitude = 91; }],
  ['經度越界', c => { c.sources.rainfall.longitude = -181; }],
  ['錯誤微震類型', c => { c.rules.microseismic.warningTypes = [1]; }],
  ['過多微震類型', c => { c.rules.microseismic.warningTypes = Array(101).fill('noise'); }],
  ['過長站名', c => { c.sources.rainfall.stationName = 'x'.repeat(201); }]
])('拒絕%s且錯誤不洩露輸入', (_name, mutate) => {
  const config = service.defaultWarningConfig();
  mutate(config);
  expect(() => service.validateWarningConfig(config)).toThrow();
  try { service.validateWarningConfig(config); } catch (error) {
    expect(error.status).toBe(400);
    expect(error.message).not.toMatch(/秘密|secret|\/private|DB_PASSWORD/);
  }
});
