// Shared compact 15px action icons for Workbench tables and controls.
import type { ReactElement } from 'react';

export function SettingsGearIcon(): ReactElement {
  return (
    <svg viewBox="0 0 16 16"
         width={15}
         height={15}
         aria-hidden="true">
      <path d="M8 10.25A2.25 2.25 0 108 5.75a2.25 2.25 0 000 4.5z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35" />
      <path d="M13.2 8a5.2 5.2 0 00-.08-.9l1.38-1.08-1.2-2.08-1.66.52a5.2 5.2 0 00-1.56-.9L9.8 1.8H7.4l-.28 1.76a5.2 5.2 0 00-1.56.9l-1.66-.52-1.2 2.08L4.08 7.1a5.2 5.2 0 000 1.8L2.7 9.98l1.2 2.08 1.66-.52a5.2 5.2 0 001.56.9l.28 1.76h2.4l.28-1.76a5.2 5.2 0 001.56-.9l1.66.52 1.2-2.08-1.38-1.08c.05-.3.08-.6.08-.9z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round" />
    </svg>
  );
}

export function TrashIcon(): ReactElement {
  return (
    <svg viewBox="0 0 16 16"
         width={15}
         height={15}
         aria-hidden="true">
      <path d="M3 4.25h10M6.25 4.25V3a1 1 0 011-1h1.5a1 1 0 011 1v1.25M4.75 4.25l.5 8.5a1 1 0 001 .95h3.5a1 1 0 001-.95l.5-8.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round" />
    </svg>
  );
}

export function CopyIcon(): ReactElement {
  return (
    <svg viewBox="0 0 16 16"
         width={14}
         height={14}
         aria-hidden="true">
      <rect x="5.5"
            y="5.5"
            width="8"
            height="8"
            rx="1.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35" />
      <path d="M10.5 5.5V3.75A1.25 1.25 0 009.25 2.5h-5.5A1.25 1.25 0 002.5 3.75v5.5a1.25 1.25 0 001.25 1.25H5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35" />
    </svg>
  );
}
