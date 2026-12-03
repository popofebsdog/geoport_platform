import { apiUrl, fetchWithAccount } from '@/utils/urls.js'

async function request(projectId, path, options) {
  const response = await fetchWithAccount(apiUrl(`gis-assistant/${encodeURIComponent(projectId)}${path}`), options)
  const result = await response.json()
  if (!response.ok || !result.success) throw new Error(result.message || 'AI 助理暫時無法使用')
  return result.data
}
export const gisAssistantApi = {
  status: (projectId, signal) => request(projectId, '', { signal, cache: 'no-store' }),
  chat: (projectId, messages, selectedLayerId, signal) => request(projectId, '/chat', {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, selectedLayerId: selectedLayerId || null })
  })
}
