// Workbench Home live site preview frame: macOS Chrome desktop window <-> iPhone chassis with localStorage persistence.
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';

export type TPreviewDevice = 'desktop' | 'mobile';

export const HOME_PREVIEW_DEVICE_KEY = 'mosetta.workbench.homePreviewDevice';

const DESKTOP_WIDTH = 1440;
const DESKTOP_HEIGHT = 900;
const MOBILE_WIDTH = 390;
const MOBILE_HEIGHT = 844;

function readSavedDevice(): TPreviewDevice {
  if (typeof window === 'undefined') return 'desktop';
  try {
    return window.localStorage.getItem(HOME_PREVIEW_DEVICE_KEY) === 'mobile' ? 'mobile' : 'desktop';
  } catch {
    // safe: localStorage may be blocked in restricted contexts
    return 'desktop';
  }
}

function saveDevice(device: TPreviewDevice): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(HOME_PREVIEW_DEVICE_KEY, device);
  } catch {
    // safe: persisting preview device preference is best-effort
  }
}

const DesktopIcon = (
  <svg viewBox="0 0 16 16"
       width={14}
       height={14}
       aria-hidden="true">
    <rect x="2"
          y="2.5"
          width="12"
          height="8.5"
          rx="1.4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35" />
    <path d="M5.5 13.5h5M8 11v2.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round" />
  </svg>
);

const MobileIcon = (
  <svg viewBox="0 0 16 16"
       width={14}
       height={14}
       aria-hidden="true">
    <rect x="4.5"
          y="1.75"
          width="7"
          height="12.5"
          rx="1.6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35" />
    <path d="M7 12.25h2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round" />
  </svg>
);

const LinkOutIcon = (
  <svg viewBox="0 0 16 16"
       width={14}
       height={14}
       aria-hidden="true">
    <path d="M6.5 3.5H3.5v9h9V9.5M9 3.5h3.5V7M12.5 3.5L7.5 8.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

function PreviewChromeBars({ host, fullUrl, device, onChooseDevice }: {
  readonly host: string;
  readonly fullUrl: string;
  readonly device: TPreviewDevice;
  readonly onChooseDevice: (next: TPreviewDevice) => void;
}): ReactElement {
  return (
    <>
      <div className="workbench__home-chrome-titlebar">
        <span className="workbench__home-chrome-lights"
              aria-hidden="true">
          <span className="workbench__home-chrome-dot workbench__home-chrome-dot--close" />
          <span className="workbench__home-chrome-dot workbench__home-chrome-dot--min" />
          <span className="workbench__home-chrome-dot workbench__home-chrome-dot--max" />
        </span>
        <span className="workbench__home-chrome-tab">{host}</span>
        <div className="workbench__home-device-toggle"
             role="group"
             aria-label="Preview viewport">
          <button type="button"
                  className={`workbench__home-device-btn${device === 'desktop' ? ' workbench__home-device-btn--active' : ''}`}
                  aria-label="Desktop preview"
                  aria-pressed={device === 'desktop'}
                  data-test-id="home-preview-device-desktop"
                  data-tooltip="Desktop (macOS Chrome)"
                  onClick={() => onChooseDevice('desktop')}>
            {DesktopIcon}
          </button>
          <button type="button"
                  className={`workbench__home-device-btn${device === 'mobile' ? ' workbench__home-device-btn--active' : ''}`}
                  aria-label="Mobile preview"
                  aria-pressed={device === 'mobile'}
                  data-test-id="home-preview-device-mobile"
                  data-tooltip="Mobile (iPhone 390px)"
                  onClick={() => onChooseDevice('mobile')}>
            {MobileIcon}
          </button>
        </div>
      </div>

      <div className="workbench__home-chrome-toolbar">
        <div className="workbench__home-chrome-address"
             title={fullUrl}>
          <span className="workbench__home-chrome-url">{fullUrl}</span>
          <a className="workbench__home-chrome-open"
             href="/"
             target="_blank"
             rel="noreferrer"
             aria-label="Open live site in a new tab"
             data-test-id="workbench-home-open-site"
             data-tooltip="Open live site in a new tab">
            {LinkOutIcon}
          </a>
        </div>
      </div>
    </>
  );
}

export function HomePreviewCard({ origin, publicOrigin, host }: {
  readonly origin: string;
  readonly publicOrigin: string | null;
  readonly host: string;
}): ReactElement {
  const [device, setDevice] = useState<TPreviewDevice>(readSavedDevice);
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [previewBox, setPreviewBox] = useState<HTMLDivElement | null>(null);
  const [previewSize, setPreviewSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });

  useEffect(() => {
    if (!previewBox) return undefined;
    const measure = (): void => setPreviewSize({ width: previewBox.clientWidth, height: previewBox.clientHeight });
    measure();
    const Observer = previewBox.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return undefined;
    const observer = new Observer(measure);
    observer.observe(previewBox);
    return () => observer.disconnect();
  }, [previewBox]);

  const chooseDevice = (next: TPreviewDevice): void => {
    setDevice(next);
    saveDevice(next);
  };

  const fullUrl = `${(publicOrigin || origin || `https://${host}`).replace(/\/+$/, '')}/`;
  const desktopScale = previewSize.width ? Math.min(previewSize.width / DESKTOP_WIDTH, previewSize.height / DESKTOP_HEIGHT) : 1;
  const mobileScale = previewSize.width
    ? Math.min(Math.max(120, previewSize.width - 48) / MOBILE_WIDTH, Math.max(200, previewSize.height - 44) / MOBILE_HEIGHT, 0.72)
    : 0.45;

  return (
    <section className="workbench__home-card workbench__home-chrome"
             data-test-id="workbench-home-preview-card"
             data-device={device}>
      <PreviewChromeBars host={host}
                         fullUrl={fullUrl}
                         device={device}
                         onChooseDevice={chooseDevice} />
      <div ref={setPreviewBox}
           className={`workbench__home-preview${device === 'mobile' ? ' workbench__home-preview--mobile' : ''}${frameLoaded ? '' : ' workbench__home-preview--loading'}`}
           data-test-id="workbench-home-preview"
           data-device={device}
           data-loaded={frameLoaded || undefined}
           data-preview-scale={(device === 'mobile' ? mobileScale : desktopScale).toFixed(3)}>
        {device === 'mobile' ? (
          <div className="workbench__home-iphone"
               data-test-id="workbench-home-iphone">
            <div className="workbench__home-iphone-notch"
                 aria-hidden="true" />
            <div className="workbench__home-iphone-screen"
                 style={{ width: `${Math.round(MOBILE_WIDTH * mobileScale)}px`, height: `${Math.round(MOBILE_HEIGHT * mobileScale)}px` }}>
              <iframe className="workbench__home-frame"
                      title="The site's home page (mobile)"
                      src="/"
                      loading="lazy"
                      style={{ width: `${MOBILE_WIDTH}px`, height: `${MOBILE_HEIGHT}px`, transform: `scale(${mobileScale})` }}
                      onLoad={() => setFrameLoaded(true)} />
            </div>
            <div className="workbench__home-iphone-bar"
                 aria-hidden="true" />
          </div>
        ) : (
          <iframe className="workbench__home-frame"
                  title="The site's home page"
                  src="/"
                  loading="lazy"
                  style={{ width: `${DESKTOP_WIDTH}px`, height: `${DESKTOP_HEIGHT}px`, transform: `scale(${desktopScale})` }}
                  onLoad={() => setFrameLoaded(true)} />
        )}
        {frameLoaded ? null : (
          <div className="workbench__home-veil"
               aria-label="Loading the home page">
            <span className="workbench__spinner" />
          </div>
        )}
      </div>
    </section>
  );
}
