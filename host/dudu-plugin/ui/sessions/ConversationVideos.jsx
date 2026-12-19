import { useEffect, useMemo, useRef, useState } from 'react';
import { markdownVideoLinks } from '../../../markdown-video-links.mjs';

function ConversationVideo({ url, name }) {
  const [loaded, setLoaded] = useState();
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl;
    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal, credentials: 'same-origin' });
        if (!response.ok) return;
        const video = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(video);
        setLoaded(objectUrl);
      } catch { /* The original file link is still available in the reply. */ }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);
  if (!loaded) return null;
  return <video className="dudu-conversation-video" src={loaded} aria-label={name}
    controls playsInline onError={() => { URL.revokeObjectURL(loaded); setLoaded(undefined); }} />;
}

function ConversationVideoList({ sessionId, seq, videos }) {
  const anchor = useRef(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver !== 'function') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    }, { rootMargin: '120px 0px' });
    observer.observe(anchor.current);
    return () => observer.disconnect();
  }, []);
  return <div ref={anchor} className="dudu-conversation-videos">{visible && videos.map(([source, name]) => {
    const url = new URL('api/dudu/desktop-video', document.baseURI);
    url.search = new URLSearchParams({ sessionId, seq, source }).toString();
    return <ConversationVideo key={url.href} url={url.href} name={name} />;
  })}</div>;
}

/** DSH owns reply text, selection, and file actions. Its tail slot adds only the playable media. */
export function ConversationVideos({ sessionId, turn, seq }) {
  const reply = turn?.data?.get('turn-tail')?.closing;
  const videos = useMemo(() => {
    if (!reply?.finalNode?.messageId || reply.finalNode.seq !== seq) return [];
    const sources = new Map();
    for (const block of reply.blocks) {
      if (block.kind !== 'text') continue;
      for (const { source, name } of markdownVideoLinks(block.text)) sources.set(source, name);
    }
    return [...sources].slice(0, 12);
  }, [reply, seq]);
  if (!sessionId || !videos.length) return null;
  return <ConversationVideoList key={`${sessionId}:${seq}`} sessionId={sessionId} seq={seq} videos={videos} />;
}
