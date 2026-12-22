import { useRef } from 'react';
import type { KeyboardEvent, PointerEvent, ReactElement } from 'react';
import {
  CROP_PRESETS,
  computeAspectCrop,
  croppedPixelDimensions,
} from './mediaImageProcessor';
import type { ICropRect, IMediaFileDimensions, TCropPresetId } from './mediaImageProcessor';

export interface IMediaCropEditorProps {
  readonly previewUrl: string;
  readonly dimensions: IMediaFileDimensions | null;
  readonly preset: TCropPresetId;
  readonly rect: ICropRect;
  readonly disabled?: boolean;
  readonly onPresetChange: (preset: TCropPresetId, rect: ICropRect) => void;
  readonly onRectChange: (rect: ICropRect) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function CropPresetBar({
  dimensions,
  preset,
  rect,
  disabled,
  onPresetChange,
}: {
  readonly dimensions: IMediaFileDimensions | null;
  readonly preset: TCropPresetId;
  readonly rect: ICropRect;
  readonly disabled: boolean;
  readonly onPresetChange: (preset: TCropPresetId, rect: ICropRect) => void;
}): ReactElement {
  const output = dimensions ? croppedPixelDimensions(dimensions, rect) : null;
  return (
    <div className="wb-media-crop__presets"
         role="group"
         aria-label="Crop aspect ratio">
      {CROP_PRESETS.map((item) => (
        <button key={item.id}
                type="button"
                className={preset === item.id ? 'wb-button wb-button--main mp-btn mp-btn--primary wb-media-crop__preset' : 'wb-button mp-btn wb-media-crop__preset'}
                data-test-id={`media-crop-preset-${item.id}`}
                aria-pressed={preset === item.id}
                disabled={disabled}
                onClick={() => {
                  const next = dimensions ? computeAspectCrop(dimensions.width, dimensions.height, item.ratio) : { x: 0, y: 0, w: 1, h: 1 };
                  onPresetChange(item.id, next);
                }}>
          {item.label}
        </button>
      ))}
      {output && (
        <span className="wb-card__meta mp-meta wb-media-crop__dims"
              data-test-id="media-crop-dims">
          {output.width} × {output.height}
        </span>
      )}
    </div>
  );
}

export function MediaCropEditor({
  previewUrl,
  dimensions,
  preset,
  rect,
  disabled = false,
  onPresetChange,
  onRectChange,
}: IMediaCropEditorProps): ReactElement {
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  function onPointerDown(event: PointerEvent<HTMLDivElement>): void {
    if (disabled || preset === 'original') return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { startX: event.clientX, startY: event.clientY, origX: rect.x, origY: rect.y };
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>): void {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || !stage) return;
    const box = stage.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const dx = (event.clientX - drag.startX) / box.width;
    const dy = (event.clientY - drag.startY) / box.height;
    onRectChange({
      ...rect,
      x: clamp(drag.origX + dx, 0, Math.max(0, 1 - rect.w)),
      y: clamp(drag.origY + dy, 0, Math.max(0, 1 - rect.h)),
    });
  }

  function onFrameKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (disabled || preset === 'original') return;
    const step = event.shiftKey ? 0.05 : 0.02;
    let nx = rect.x;
    let ny = rect.y;
    if (event.key === 'ArrowLeft') nx -= step;
    else if (event.key === 'ArrowRight') nx += step;
    else if (event.key === 'ArrowUp') ny -= step;
    else if (event.key === 'ArrowDown') ny += step;
    else return;
    event.preventDefault();
    onRectChange({ ...rect, x: clamp(nx, 0, 1 - rect.w), y: clamp(ny, 0, 1 - rect.h) });
  }

  return (
    <div className="wb-media-crop"
         data-test-id="media-crop-editor">
      <CropPresetBar dimensions={dimensions}
                     preset={preset}
                     rect={rect}
                     disabled={disabled}
                     onPresetChange={onPresetChange} />
      <div ref={stageRef}
           className="wb-media-crop__stage">
        <img className="wb-media-crop__img"
             src={previewUrl}
             alt="Upload preview"
             draggable={false} />
        {preset !== 'original' && (
          <div role="slider"
               tabIndex={disabled ? -1 : 0}
               aria-label="Crop region. Drag or use arrow keys to adjust position."
               aria-valuemin={0}
               aria-valuemax={100}
               aria-valuenow={Math.round(rect.x * 100)}
               className="wb-media-crop__frame"
               data-test-id="media-crop-frame"
               style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` }}
               onPointerDown={onPointerDown}
               onPointerMove={onPointerMove}
               onPointerUp={() => {
                 dragRef.current = null; 
               }}
               onPointerCancel={() => {
                 dragRef.current = null; 
               }}
               onKeyDown={onFrameKeyDown} />
        )}
      </div>
    </div>
  );
}
