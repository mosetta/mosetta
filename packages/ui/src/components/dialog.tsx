// Shared centered Modal and ConfirmDialog primitives for NovaContour (dark & light token-driven).
import { useEffect, useId, useRef } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ClassNames } from '../cn';

export type TModalSize = 'sm' | 'md' | 'lg';

export interface IModalProps {
  readonly open: boolean;
  readonly title: string;
  readonly description?: ReactNode;
  readonly onClose: () => void;
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
  readonly size?: TModalSize;
  readonly className?: string;
  readonly scopeClassName?: string;
  readonly role?: 'dialog' | 'alertdialog';
  readonly testId?: string;
  readonly closeDisabled?: boolean;
  readonly portalHost?: Document;
}

export interface IConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly description?: ReactNode;
  readonly children?: ReactNode;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly tone?: 'danger' | 'primary';
  readonly busy?: boolean;
  readonly busyLabel?: string;
  readonly error?: string | null;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly testId?: string;
  readonly confirmTestId?: string;
  readonly cancelTestId?: string;
  readonly scopeClassName?: string;
  readonly portalHost?: Document;
}

function renderPortal(node: ReactElement, host?: Document): ReactElement {
  const targetDoc = host ?? (typeof document !== 'undefined' ? document : null);
  if (targetDoc?.body) {
    return createPortal(node, targetDoc.body);
  }
  return node;
}

/** Centered modal dialog with blurred backdrop, Escape handling, and strict direct-backdrop close. */
export function Modal(props: IModalProps): ReactElement | null {
  const {
    open, title, description, onClose, children, footer,
    size = 'md', className, scopeClassName, role = 'dialog', testId, closeDisabled = false, portalHost,
  } = props;
  const titleId = useId();
  const downOnBackdrop = useRef(false);

  useEffect(() => {
    const targetDoc = portalHost ?? (typeof document !== 'undefined' ? document : null);
    if (!open || !targetDoc) return undefined;
    const activeDoc = targetDoc;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || closeDisabled) return;
      if (activeDoc.querySelector('[data-select-menu]')) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    activeDoc.addEventListener('keydown', onKeyDown, true);
    return () => activeDoc.removeEventListener('keydown', onKeyDown, true);
  }, [open, closeDisabled, onClose, portalHost]);

  if (!open) return null;

  return renderPortal(
    <div className={ClassNames.join('nc-dialog-backdrop', scopeClassName)}
         data-nc-dialog=""
         data-test-id={testId ? `${testId}-backdrop` : undefined}
         onPointerDown={(event) => {
           downOnBackdrop.current = event.target === event.currentTarget;
           event.stopPropagation();
         }}
         onMouseDown={(event) => {
           event.stopPropagation();
         }}
         onClick={(event) => {
           event.stopPropagation();
           if (!closeDisabled && event.target === event.currentTarget && downOnBackdrop.current) {
             onClose();
           }
           downOnBackdrop.current = false;
         }}>
      <div className={ClassNames.join('nc-dialog', `nc-dialog--${size}`, className)}
           role={role}
           aria-modal="true"
           aria-labelledby={titleId}
           data-size={size}
           data-test-id={testId}
           onPointerDown={(event) => {
             downOnBackdrop.current = false;
             event.stopPropagation();
           }}
           onClick={(event) => event.stopPropagation()}>
        <div className="nc-dialog__header">
          <h2 id={titleId}
              className="nc-dialog__title">{title}</h2>
          {!closeDisabled ? (
            <button type="button"
                    className="nc-dialog__close"
                    aria-label="Close dialog"
                    onClick={onClose}>×</button>
          ) : null}
        </div>
        {description ? <div className="nc-dialog__desc">{description}</div> : null}
        {children ? <div className="nc-dialog__body">{children}</div> : null}
        {footer ? <div className="nc-dialog__footer">{footer}</div> : null}
      </div>
    </div>,
    portalHost,
  );
}

/** Standard confirmation dialog for destructive or high-impact actions. */
export function ConfirmDialog(props: IConfirmDialogProps): ReactElement | null {
  const {
    open,
    title,
    description,
    children,
    confirmLabel,
    cancelLabel = 'Cancel',
    tone = 'danger',
    busy = false,
    busyLabel = 'Working…',
    error = null,
    onConfirm,
    onCancel,
    testId = 'confirm-dialog',
    confirmTestId,
    cancelTestId,
    scopeClassName,
    portalHost,
  } = props;

  const body = children || error ? (
    <>
      {children}
      {error ? <p className="nc-dialog__error"
                  role="alert">{error}</p> : null}
    </>
  ) : undefined;

  return (
    <Modal open={open}
           title={title}
           description={description}
           size="sm"
           role="alertdialog"
           testId={testId}
           scopeClassName={scopeClassName}
           portalHost={portalHost}
           closeDisabled={busy}
           onClose={onCancel}
           footer={(
             <>
               <button type="button"
                       className="nc-dialog__btn"
                       disabled={busy}
                       data-test-id={cancelTestId ?? `${testId}-cancel`}
                       onClick={onCancel}>{cancelLabel}</button>
               <button type="button"
                       className={ClassNames.join(
                         'nc-dialog__btn',
                         tone === 'danger' ? 'nc-dialog__btn--danger' : 'nc-dialog__btn--primary',
                       )}
                       disabled={busy}
                       data-test-id={confirmTestId ?? `${testId}-confirm`}
                       onClick={onConfirm}>{busy ? busyLabel : confirmLabel}</button>
             </>
           )}>
      {body}
    </Modal>
  );
}
