import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { openSharedSockets } from '@mediamanager/app-state/realtime-sockets';
import type { openLibrary } from './library';

type Hub = Awaited<ReturnType<typeof openLibrary>>;
type Change = { cardsOnly: boolean };

export function useLibraryEvents(hub: Hub | undefined, slots: readonly { slotId: string }[]) {
  const [foreground, setForeground] = useState(!AppState.currentState || AppState.currentState === 'active');
  const [changes, setChanges] = useState(new Map<string, Change>());
  const [recordingRevisions, setRecordingRevisions] = useState(new Map<string, number>());
  const [adminRevisions, setAdminRevisions] = useState(new Map<string, number>());
  const [accessRevision, setAccessRevision] = useState(0);
  const missed = useRef(new Set<string>());
  const sockets = useMemo(() => hub && openSharedSockets(hub, notice => {
    const { slotId, type } = notice;
    if (type === 'admin-update' || type === 'group-frame') return;
    if (type === 'disconnected') { missed.current.add(slotId); return; }
    if (type === 'connected') {
      if (!missed.current.delete(slotId)) return;
      void hub.flushWatchQueue()?.catch(() => undefined);
    }
    if (type === 'recordings-changed' || type === 'connected') {
      setRecordingRevisions(previous => new Map(previous).set(slotId, (previous.get(slotId) ?? 0) + 1));
      if (type === 'recordings-changed') return;
    }
    if (type === 'configuration-changed' || type === 'connected' || type === 'access-review') {
      void hub.refreshAccess(slotId).catch(() => false).then(changed => {
        if (changed) {
          setAccessRevision(revision => revision + 1);
          if (type === 'access-review') setChanges(previous => new Map(previous).set(slotId, { cardsOnly: false }));
          setRecordingRevisions(previous => new Map(previous).set(slotId, (previous.get(slotId) ?? 0) + 1));
        }
        if (changed || type === 'configuration-changed') {
          setAdminRevisions(previous => new Map(previous).set(slotId, (previous.get(slotId) ?? 0) + 1));
        }
      });
    }
    if (type === 'access-review') return;
    setChanges(previous => new Map(previous).set(slotId, {
      cardsOnly: type === 'user-state' && previous.get(slotId)?.cardsOnly !== false,
    }));
  }), [hub]);

  useEffect(() => () => { sockets?.replace([]); }, [sockets]);
  useEffect(() => {
    if (!hub || !sockets) return;
    const update = (visible: boolean) => {
      setForeground(visible);
      const current = hub.realtimeSlots();
      const ids = new Set(current.map(slot => slot.slotId));
      for (const id of missed.current) if (!ids.has(id)) missed.current.delete(id);
      if (!visible) for (const id of ids) missed.current.add(id);
      sockets.replace(visible ? current : []);
    };
    const subscription = AppState.addEventListener('change', state => update(state === 'active'));
    update(!AppState.currentState || AppState.currentState === 'active');
    return () => subscription.remove();
  }, [hub, sockets, slots]);

  // A read may finish after a second notification for the same account.
  // Retire only the exact changes that were visible when that read began.
  function acknowledge() {
    setChanges(latest => {
      const remaining = new Map(latest);
      for (const [id, change] of changes) if (latest.get(id) === change) remaining.delete(id);
      return remaining;
    });
  }
  return { foreground, changes, recordingRevisions, adminRevisions, accessRevision, acknowledge };
}
