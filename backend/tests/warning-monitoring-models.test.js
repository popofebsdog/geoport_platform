import { test, expect } from '@jest/globals';
import { WarningMonitoringState, WarningMonitoringRun } from '../src/models/WarningMonitoring.js';

test('monitoring is additive with composite region/kind state and append-only run schema', () => {
  expect(WarningMonitoringState.getTableName()).toBe('warning_monitoring_states');
  expect(WarningMonitoringRun.getTableName()).toBe('warning_monitoring_runs');
  expect(WarningMonitoringState.primaryKeyAttributes).toEqual(['regionId', 'kind']);
  for (const key of ['settingsVersion', 'leaseToken', 'leaseUntil', 'nextPollAt', 'lastAttemptAt', 'lastSuccessAt', 'lastObservedAt', 'dataStatus', 'payload', 'evaluation']) {
    expect(WarningMonitoringState.rawAttributes[key]).toBeDefined();
  }
});
test.each(['beforeUpdate', 'beforeBulkUpdate', 'beforeDestroy', 'beforeBulkDestroy', 'beforeUpsert'])('run hook %s refuses historical mutation', async hook => {
  await expect(WarningMonitoringRun.runHooks(hook, {})).rejects.toThrow('immutable');
});
