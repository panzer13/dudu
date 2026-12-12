import { CircleArrowUp, LoaderCircle } from 'lucide-react';
import { useEffect, useReducer, useRef, useState } from 'react';
import { Button } from '../components/button.jsx';
import { useToast } from '../components/toast.jsx';
import { untilStarted } from '../lib/startup-grace.js';
import { T } from '../strings.js';

let shownNotice;

export function PluginUpdateButton({ request, host }) {
  const [state, setState] = useState(null);
  const [starting, setStarting] = useState(false);
  const [revision, refresh] = useReducer((n) => n + 1, 0);
  const button = useRef(null);
  const toast = useToast();
  const updating = starting || state?.updating;
  const shown = Boolean(updating || state?.available);

  useEffect(() => {
    let timer;
    let pending;
    const visible = () => !document.hidden && host.visible();
    function read() {
      if (!visible()) {
        clearTimeout(timer);
        pending?.abort();
        pending = null;
        return;
      }
      if (pending) return;
      clearTimeout(timer);
      const current = new AbortController();
      pending = current;
      untilStarted(() => request('plugin-update/check', {}, { signal: current.signal }), { signal: current.signal })
        .then((answer) => {
          if (pending !== current) return;
          setState(answer);
          if (!visible() || answer.outcome !== 'success') return;
          // While DSH works, these requests only read its pending state; the host owns the six-hour registry cadence.
          const delay = answer.checking || answer.updating ? 1000 : Math.max(1000, answer.checkInMs);
          timer = setTimeout(read, delay);
        }).catch(() => {}).finally(() => {
          if (pending === current) pending = null;
        });
    }
    const unsubscribe = host.subscribe(read);
    document.addEventListener('visibilitychange', read);
    window.addEventListener('online', read);
    read();
    return () => {
      unsubscribe?.();
      document.removeEventListener('visibilitychange', read);
      window.removeEventListener('online', read);
      clearTimeout(timer);
      pending?.abort();
      pending = null;
    };
  }, [request, host, revision]);

  useEffect(() => shown ? host.followDrag(button.current) : undefined, [host, shown]);
  useEffect(() => {
    const notice = state?.notice;
    if (!notice || notice.id === shownNotice) return;
    shownNotice = notice.id;
    toast({ message: host.message(notice.key, notice.version) || T.toast.failed });
  }, [host, state?.notice, toast]);

  async function install() {
    const version = state?.available;
    if (updating || !version) return;
    setStarting(true);
    try {
      const answer = await request('plugin-update/install', { version });
      if (answer.outcome !== 'success') toast({ message: host.message('updateRefused', version) || T.toast.failed });
      else setState(answer);
    } catch {
      toast({ message: host.message('updateLost') || T.shell.unavailable });
    } finally {
      setStarting(false);
      refresh();
    }
  }

  if (!shown) return null;
  return (
    <Button ref={button} variant="ghost" size="sm" disabled={updating} aria-busy={updating || undefined}
      className={updating ? 'font-normal text-muted-foreground disabled:opacity-100' : 'font-normal'} onClick={install}>
      {updating
        ? <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
        : <CircleArrowUp aria-hidden="true" />}
      {updating ? T.dashboard.updatingPlugin : T.dashboard.updatePlugin}
    </Button>
  );
}
