import { useCallback } from 'react';
import { ErrorState, LoadingState } from '@/components/ui/Feedback';
import { Icon } from '@/components/ui/Icon';
import { useAsyncData } from '@/hooks/useAsyncData';
import { useInterval } from '@/hooks/useInterval';
import * as api from '@/lib/api';
import { formatDateTime, shortenId } from '@/lib/format';

// Destructive actions read red, additive ones green, the rest neutral, so a
// glance at the log shows what was deleted vs. created.
function actionColor(action: string): string {
  if (action.includes('remove') || action.includes('prune') || action.includes('kill')) {
    return 'var(--red)';
  }
  if (action.includes('create') || action.includes('pull') || action.includes('start')) {
    return 'var(--green)';
  }
  return 'var(--text-dim)';
}

export function ActivityLog() {
  const load = useCallback(() => api.auditLog(200), []);
  const { data, error, loading, reload } = useAsyncData(load);
  useInterval(() => reload(true), 5000);

  const entries = data?.entries ?? [];

  return (
    <div className="panel">
      <div className="panel__head">
        <span className="panel__title">
          <Icon name="clock" size={16} /> Activity log
        </span>
        <span style={{ flex: 1 }} />
        <button className="btn btn--sm" onClick={() => reload(true)}>
          <Icon name="refresh" size={15} />
          <span>Refresh</span>
        </button>
      </div>
      <div className="panel__body" style={{ padding: 0 }}>
        {loading && !data ? (
          <LoadingState label="Loading activity…" />
        ) : error && !data ? (
          <ErrorState error={error} onRetry={reload} />
        ) : entries.length === 0 ? (
          <div className="empty" style={{ padding: '28px 16px' }}>
            <div className="empty__title">No mutating actions recorded yet</div>
            <div className="empty__text">
              Every create / start / stop / remove / prune that passes through this app is logged
              here, so you can review later what was deleted and when.
            </div>
          </div>
        ) : (
          <div className="table-wrap" style={{ maxHeight: 340, overflow: 'auto' }}>
            <table className="data">
              <thead>
                <tr>
                  <th style={{ width: 170 }}>When</th>
                  <th style={{ width: 170 }}>Action</th>
                  <th>Target</th>
                  <th style={{ width: 80 }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry, index) => (
                  <tr key={`${entry.ts}-${entry.path}-${index}`}>
                    <td className="cell-dim nowrap">{formatDateTime(entry.ts)}</td>
                    <td className="nowrap" style={{ color: actionColor(entry.action) }}>
                      {entry.action}
                    </td>
                    <td className="cell-mono">{entry.target ? shortenId(entry.target, 16) : '—'}</td>
                    <td className="cell-dim">{entry.status ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
