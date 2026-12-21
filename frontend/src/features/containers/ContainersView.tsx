import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ViewProps } from '@/app/types';
import { useDialog } from '@/components/ui/dialogContext';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/Feedback';
import { Icon } from '@/components/ui/Icon';
import { useToast } from '@/components/ui/toastContext';
import { useAsyncData } from '@/hooks/useAsyncData';
import { useInterval } from '@/hooks/useInterval';
import * as api from '@/lib/api';
import { formatBytes } from '@/lib/format';
import type { ContainerSummary } from '@/types/docker';
import { ContainerDetailDrawer } from './components/ContainerDetailDrawer';
import { ContainerRow } from './components/ContainerRow';
import { RunContainerDialog } from './components/RunContainerDialog';
import { performContainerAction, type ContainerAction } from './containerActions';
import { getContainerName, getNetworkBytes, isContainerActive } from './containerUtils';

type ContainerBucket = 'all' | 'running' | 'stopped';
const BUCKETS: ContainerBucket[] = ['all', 'running', 'stopped'];

type SortKey = 'name' | 'image' | 'status' | 'size' | 'net';
type SortDir = 'asc' | 'desc';

// Columns that read naturally ascending on first click; the rest default to
// descending so the "most used" container surfaces at the top.
const ASC_FIRST: SortKey[] = ['name', 'image', 'status'];

export function ContainersView({ filter, refreshSignal, setPrimaryAction, onMutated }: ViewProps) {
  const toast = useToast();
  const { confirm } = useDialog();
  const [bucket, setBucket] = useState<ContainerBucket>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>('net');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  // Per-container network throughput (rx+tx bytes/sec) for running containers.
  const [netRates, setNetRates] = useState<Record<string, number>>({});
  // In-flight container action per container id, so rows can show a spinner.
  const [busyActions, setBusyActions] = useState<Record<string, ContainerAction>>({});

  const { data, error, loading, reload } = useAsyncData(
    () => api.listContainers(true, false),
    refreshSignal,
  );
  useInterval(() => void reload(true), 4000);

  // Writable-layer sizes require `size=1`, which makes the daemon stat every
  // container rootfs (roughly 2.6x slower than a plain list), so they are
  // fetched on a slower cadence and merged into the fast-polled list by id.
  const { data: sizedData, reload: reloadSizes } = useAsyncData(
    () => api.listContainers(true, true),
    refreshSignal,
  );
  useInterval(() => void reloadSizes(true), 20000);

  const sizeById = useMemo(() => {
    const sizes: Record<string, number> = {};
    for (const container of sizedData ?? []) {
      if (container.SizeRw != null) sizes[container.Id] = container.SizeRw;
    }
    return sizes;
  }, [sizedData]);

  useEffect(() => {
    setPrimaryAction({ label: 'Run container', icon: 'plus', onClick: () => setRunOpen(true) });
    return () => setPrimaryAction(null);
  }, [setPrimaryAction]);

  const containers = useMemo(() => data ?? [], [data]);

  // Docker exposes no request counter, so network traffic is the closest proxy
  // for "most used". Take a one-shot stats sample per running container on a 7s
  // cadence and derive the rate from the delta between consecutive samples.
  const containersRef = useRef<ContainerSummary[]>(containers);
  const prevNetRef = useRef<Record<string, { bytes: number; time: number }>>({});
  const statsInFlight = useRef(false);
  useEffect(() => {
    containersRef.current = containers;
  }, [containers]);

  const refreshNetRates = useCallback(async () => {
    if (statsInFlight.current) return;
    const running = containersRef.current.filter(
      (container) => container.State.toLowerCase() === 'running',
    );
    if (running.length === 0) {
      prevNetRef.current = {};
      setNetRates((prev) => (Object.keys(prev).length ? {} : prev));
      return;
    }
    statsInFlight.current = true;
    try {
      const samples = await Promise.all(
        running.map(async (container) => {
          try {
            return { id: container.Id, sample: await api.containerStats(container.Id) };
          } catch {
            return null; // container stopped or stats unavailable; skip silently
          }
        }),
      );
      const nextRates: Record<string, number> = {};
      const nextPrev: Record<string, { bytes: number; time: number }> = {};
      samples.forEach((entry) => {
        if (!entry) return;
        const bytes = getNetworkBytes(entry.sample);
        const parsed = Date.parse(entry.sample.read || '');
        const time = Number.isNaN(parsed) ? Date.now() : parsed;
        const prev = prevNetRef.current[entry.id];
        if (prev && time > prev.time) {
          nextRates[entry.id] = Math.max(0, (bytes - prev.bytes) / ((time - prev.time) / 1000));
        }
        nextPrev[entry.id] = { bytes, time };
      });
      prevNetRef.current = nextPrev;
      setNetRates(nextRates);
    } finally {
      statsInFlight.current = false;
    }
  }, []);

  useInterval(() => void refreshNetRates(), 7000);

  const rows = useMemo(() => {
    const search = filter.toLowerCase();
    const filtered = containers.filter((container) => {
      const active = isContainerActive(container);
      if (bucket === 'running' && !active) return false;
      if (bucket === 'stopped' && active) return false;
      if (!search) return true;

      const searchableText = [
        getContainerName(container),
        container.Image,
        container.Id,
        container.Status,
        container.State,
        JSON.stringify(container.Labels || {}),
      ]
        .join(' ')
        .toLowerCase();
      return searchableText.includes(search);
    });

    const dir = sortDir === 'asc' ? 1 : -1;
    const sortValue = (container: ContainerSummary): string | number => {
      switch (sortKey) {
        case 'name':
          return getContainerName(container).toLowerCase();
        case 'image':
          return container.Image.toLowerCase();
        case 'status':
          return String(container.State).toLowerCase();
        case 'size':
          return sizeById[container.Id] ?? container.SizeRw ?? -1;
        case 'net':
          // Unknown (not yet measured / stopped) sorts below any real traffic.
          return netRates[container.Id] ?? -1;
      }
    };
    return [...filtered].sort((a, b) => {
      const va = sortValue(a);
      const vb = sortValue(b);
      if (typeof va === 'string' && typeof vb === 'string') return va.localeCompare(vb) * dir;
      const na = va as number;
      const nb = vb as number;
      if (na === nb) return 0;
      return (na > nb ? 1 : -1) * dir;
    });
  }, [containers, bucket, filter, sortKey, sortDir, netRates, sizeById]);

  const handleAction = async (action: ContainerAction, container: ContainerSummary) => {
    setBusyActions((prev) => ({ ...prev, [container.Id]: action }));
    try {
      const changed = await performContainerAction(
        action,
        { Id: container.Id, name: getContainerName(container) },
        { toast, confirm },
      );
      if (changed) {
        void reload(true);
        void reloadSizes(true);
        onMutated?.();
      }
    } finally {
      setBusyActions((prev) => {
        const next = { ...prev };
        delete next[container.Id];
        return next;
      });
    }
  };

  const handleMutated = () => {
    void reload(true);
    void reloadSizes(true);
    onMutated?.();
  };

  const prune = async () => {
    const confirmed = await confirm({
      title: 'Prune stopped containers',
      message: 'Remove all stopped containers? This cannot be undone.',
      confirmLabel: 'Prune',
    });
    if (!confirmed) return;

    try {
      const result = await api.pruneContainers();
      const count = (result.ContainersDeleted || []).length;
      toast.success(
        `Pruned ${count} container(s), reclaimed ${formatBytes(result.SpaceReclaimed || 0)}`,
      );
      handleMutated();
    } catch (requestError) {
      toast.error(requestError instanceof Error ? requestError.message : String(requestError));
    }
  };

  const runningCount = containers.filter((container) => container.State === 'running').length;

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir(ASC_FIRST.includes(key) ? 'asc' : 'desc');
    }
  };

  return (
    <>
      <div className="view-head">
        <div className="toolbar">
          <div className="segmented">
            {BUCKETS.map((value) => (
              <button
                key={value}
                className={bucket === value ? 'is-active' : ''}
                onClick={() => setBucket(value)}
              >
                {value[0].toUpperCase() + value.slice(1)}
              </button>
            ))}
          </div>
          <button className="btn btn--sm" onClick={prune}>
            <Icon name="prune" size={15} />
            <span>Prune stopped</span>
          </button>
        </div>
        <span className="view-head__spacer" />
        <div className="muted nowrap">
          {containers.length} total · {runningCount} running
        </div>
      </div>

      {loading && !data ? (
        <LoadingState label="Loading containers…" />
      ) : error && !data ? (
        <ErrorState error={error} onRetry={reload} />
      ) : rows.length === 0 ? (
        <EmptyState
          iconName="container"
          title={containers.length ? 'No containers match' : 'No containers yet'}
          text={
            containers.length
              ? 'Try a different filter or search term.'
              : 'Run a container from an image to get started.'
          }
          action={
            containers.length
              ? null
              : {
                  label: 'Run container',
                  icon: 'plus',
                  onClick: () => setRunOpen(true),
                }
          }
        />
      ) : (
        <div className="panel">
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <SortHeader
                    label="Name"
                    width="22%"
                    active={sortKey === 'name'}
                    dir={sortDir}
                    onClick={() => toggleSort('name')}
                  />
                  <SortHeader
                    label="Image"
                    width="17%"
                    active={sortKey === 'image'}
                    dir={sortDir}
                    onClick={() => toggleSort('image')}
                  />
                  <SortHeader
                    label="Status"
                    width="12%"
                    active={sortKey === 'status'}
                    dir={sortDir}
                    onClick={() => toggleSort('status')}
                  />
                  <th style={{ width: '14%' }}>Ports</th>
                  <SortHeader
                    label="Size"
                    width="9%"
                    active={sortKey === 'size'}
                    dir={sortDir}
                    onClick={() => toggleSort('size')}
                  />
                  <SortHeader
                    label="Net"
                    width="11%"
                    active={sortKey === 'net'}
                    dir={sortDir}
                    onClick={() => toggleSort('net')}
                  />
                  <th className="right" style={{ width: '15%' }}>
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((container) => (
                  <ContainerRow
                    key={container.Id}
                    container={container}
                    netRate={netRates[container.Id] ?? null}
                    sizeBytes={sizeById[container.Id] ?? null}
                    busyAction={busyActions[container.Id] ?? null}
                    onOpen={() => setSelectedId(container.Id)}
                    onAction={handleAction}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {selectedId && (
        <ContainerDetailDrawer
          id={selectedId}
          onClose={() => setSelectedId(null)}
          onChanged={handleMutated}
        />
      )}
      {runOpen && <RunContainerDialog onClose={() => setRunOpen(false)} onDone={handleMutated} />}
    </>
  );
}

function SortHeader({
  label,
  width,
  active,
  dir,
  onClick,
}: {
  label: string;
  width: string;
  active: boolean;
  dir: SortDir;
  onClick: () => void;
}) {
  return (
    <th
      className={`sortable${active ? ' is-active' : ''}`}
      style={{ width }}
      onClick={onClick}
      title={`Sort by ${label}`}
    >
      {label}
      <span className="sortable__arrow" aria-hidden="true">
        {active ? (dir === 'asc' ? '▲' : '▼') : ''}
      </span>
    </th>
  );
}
