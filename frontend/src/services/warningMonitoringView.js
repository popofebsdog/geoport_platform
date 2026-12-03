const healthText = { error: '來源連線失敗', stale: '資料已過期', empty: '無資料', not_configured: '未設定來源', disabled: '未啟用', unpublished: '未正式發布', pending: '等待取數', missing: '尚無觀測資料', invalid: '資料驗證失敗', config_changed: '設定已換版，等待取數' }

export function managedStatus(kind, source, config) {
  if (!config) return { level: 'unknown', text: '未正式發布', enabled: true }
  if (!config.sources?.[kind]?.enabled || !config.rules?.[kind]?.enabled) return { level: 'unknown', text: '未啟用', enabled: false }
  const evaluation = source?.evaluation
  const healthy = source?.dataStatus === 'ok'
  const level = ['high', 'medium', 'normal', 'unknown'].includes(evaluation?.level) ? evaluation.level : 'unknown'
  // A lost source cannot clear an existing alert or turn a missing result green.
  if (!healthy) return { level: ['high', 'medium'].includes(level) ? level : 'unknown', enabled: true,
    text: healthText[source?.dataStatus] || '等待取數', reason: evaluation?.reason || '' }
  return { level, text: evaluation?.reason || ({ high: '紅色警戒', medium: '黃色警戒', normal: '正常', unknown: '無法判定' })[level], enabled: true }
}

export function managedChartPayload(source) {
  const historical = source?.data && source.dataStatus === 'stale' && source.chartStatus === 'historical'
  return { ...(source?.data || {}), dataStatus: historical ? 'historical' : source?.dataStatus || 'not_configured',
    monitoringNotice: historical ? (source.data.dataType === 'microseismic'
      ? '警示訊號已過期；事件紀錄僅供檢視' : '歷史事件紀錄，不代表目前監測狀態') : '' }
}
