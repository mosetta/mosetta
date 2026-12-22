import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { IMediaItem } from './mediaModel';

interface IQueueEntry {
  readonly start: () => void;
  active: boolean;
  released: boolean;
}

/** Caps simultaneous thumbnail/image decodes across the media grid and picker. */
export class MediaImageQueue {
  private readonly pending: IQueueEntry[] = [];

  private activeCount = 0;

  constructor(private readonly maxConcurrent = 5) {}

  get active(): number {
    return this.activeCount;
  }

  acquire(onStart: () => void): () => void {
    const entry: IQueueEntry = { start: onStart, active: false, released: false };
    if (this.activeCount < this.maxConcurrent) {
      entry.active = true;
      this.activeCount += 1;
      onStart();
    } else {
      this.pending.push(entry);
    }
    return () => {
      if (entry.released) return;
      entry.released = true;
      if (entry.active) {
        entry.active = false;
        this.activeCount = Math.max(0, this.activeCount - 1);
        this.pump();
      } else {
        const idx = this.pending.indexOf(entry);
        if (idx !== -1) this.pending.splice(idx, 1);
      }
    };
  }

  private pump(): void {
    while (this.activeCount < this.maxConcurrent && this.pending.length > 0) {
      const next = this.pending.shift();
      if (!next || next.released) continue;
      next.active = true;
      this.activeCount += 1;
      next.start();
    }
  }
}

export const sharedMediaImageQueue = new MediaImageQueue(5);

export function QueuedMediaImage({
  item,
  large = false,
  queue = sharedMediaImageQueue,
}: {
  readonly item: IMediaItem;
  readonly large?: boolean;
  readonly queue?: MediaImageQueue;
}): ReactElement {
  const preferred = large ? item.reference : (item.thumbUrl ?? item.reference);
  const [src, setSrc] = useState(preferred);
  const [permitted, setPermitted] = useState(large);
  const [loaded, setLoaded] = useState(false);
  const releaseRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setSrc(preferred);
    setLoaded(false);
  }, [preferred]);

  useEffect(() => {
    if (large) {
      setPermitted(true);
      return undefined;
    }
    setPermitted(false);
    let disposed = false;
    const release = queue.acquire(() => {
      if (!disposed) setPermitted(true);
    });
    releaseRef.current = release;
    return () => {
      disposed = true;
      release();
      if (releaseRef.current === release) releaseRef.current = null;
    };
  }, [large, preferred, queue]);

  function finish(): void {
    setLoaded(true);
    releaseRef.current?.();
    releaseRef.current = null;
  }

  const frameClass = large
    ? 'wb-media__preview-frame wb-media__preview-frame--large'
    : 'wb-media__preview-frame';
  const imgClass = large
    ? 'wb-media__preview wb-media__preview--large'
    : `wb-media__preview${loaded ? ' wb-media__preview--ready' : ''}`;
  const frameStyle = large && item.width && item.height
    ? { aspectRatio: `${item.width} / ${item.height}` }
    : undefined;

  return (
    <span className={frameClass}
          style={frameStyle}
          data-loaded={loaded ? 'true' : 'false'}>
      {permitted ? (
        <img className={imgClass}
             src={src}
             width={item.width}
             height={item.height}
             loading="lazy"
             decoding="async"
             alt={large ? item.title : ''}
             onLoad={finish}
             onError={() => {
               if (src !== item.reference) setSrc(item.reference);
               else finish();
             }} />
      ) : null}
    </span>
  );
}
