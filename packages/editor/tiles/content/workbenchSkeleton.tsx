// Structural section skeletons mirroring real Workbench layouts (tables, palette cards, page lists, forms, telemetry).
import type { ReactElement } from 'react';
import './workbenchPage.css';

export type TWorkbenchSkeletonVariant = 'table' | 'cards' | 'pages' | 'form' | 'telemetry';

export interface IWorkbenchSkeletonProps {
  readonly variant: TWorkbenchSkeletonVariant;
  readonly label: string;
  readonly rows?: number;
  readonly testId?: string;
}

function TableSkeleton({ rows }: { readonly rows: number }): ReactElement {
  return (
    <div className="wb-skel__table">
      <div className="wb-skel__row wb-skel__row--head">
        <span className="wb-skel__bar wb-skel__bar--w40" />
        <span className="wb-skel__bar wb-skel__bar--w65" />
        <span className="wb-skel__bar wb-skel__bar--w24" />
      </div>
      {Array.from({ length: rows }, (_, idx) => (
        <div className="wb-skel__row"
             key={idx}>
          <span className="wb-skel__bar wb-skel__bar--w55" />
          <span className="wb-skel__bar wb-skel__bar--w80" />
          <span className="wb-skel__bar wb-skel__bar--w32" />
        </div>
      ))}
    </div>
  );
}

function CardsSkeleton({ rows }: { readonly rows: number }): ReactElement {
  return (
    <div className="wb-skel__cards">
      {Array.from({ length: rows }, (_, idx) => (
        <div className="wb-skel__card"
             key={idx}>
          <span className="wb-skel__cover" />
          <div className="wb-skel__card-body">
            <div className="wb-skel__card-head">
              <span className="wb-skel__icon" />
              <span className="wb-skel__bar wb-skel__bar--w48" />
            </div>
            <span className="wb-skel__bar wb-skel__bar--w85" />
            <span className="wb-skel__bar wb-skel__bar--w60" />
          </div>
        </div>
      ))}
    </div>
  );
}

function PagesSkeleton({ rows }: { readonly rows: number }): ReactElement {
  return (
    <div className="wb-skel__pages">
      <div className="wb-skel__toolbar">
        <span className="wb-skel__bar wb-skel__bar--title" />
        <span className="wb-skel__bar wb-skel__bar--btn" />
      </div>
      <div className="wb-skel__list">
        {Array.from({ length: rows }, (_, idx) => (
          <div className="wb-skel__page-row"
               key={idx}>
            <span className="wb-skel__bar wb-skel__bar--w48" />
            <span className="wb-skel__bar wb-skel__bar--w24" />
          </div>
        ))}
      </div>
    </div>
  );
}

function FormSkeleton(): ReactElement {
  return (
    <div className="wb-skel__form">
      <div className="wb-skel__panel">
        <span className="wb-skel__bar wb-skel__bar--w32" />
        <span className="wb-skel__input" />
        <span className="wb-skel__bar wb-skel__bar--w48" />
        <span className="wb-skel__input" />
      </div>
      <div className="wb-skel__panel">
        <span className="wb-skel__bar wb-skel__bar--w40" />
        <span className="wb-skel__bar wb-skel__bar--w85" />
        <span className="wb-skel__bar wb-skel__bar--w65" />
      </div>
    </div>
  );
}

function TelemetrySkeleton({ rows }: { readonly rows: number }): ReactElement {
  return (
    <div className="wb-skel__telemetry">
      {Array.from({ length: rows }, (_, idx) => (
        <div className="wb-skel__tel-row"
             key={idx}>
          <span className="wb-skel__bar wb-skel__bar--w24" />
          <span className="wb-skel__bar wb-skel__bar--w65" />
          <span className="wb-skel__bar wb-skel__bar--w18" />
        </div>
      ))}
    </div>
  );
}

export function WorkbenchSkeleton({ variant, label, rows, testId = 'workbench-skeleton' }: IWorkbenchSkeletonProps): ReactElement {
  const count = rows ?? (variant === 'cards' ? 4 : variant === 'pages' ? 6 : 4);
  return (
    <div className={`wb-skel wb-skel--${variant}`}
         role="status"
         aria-busy="true"
         aria-label={label}
         data-test-id={testId}>
      {variant === 'table' ? <TableSkeleton rows={count} /> : null}
      {variant === 'cards' ? <CardsSkeleton rows={count} /> : null}
      {variant === 'pages' ? <PagesSkeleton rows={count} /> : null}
      {variant === 'form' ? <FormSkeleton /> : null}
      {variant === 'telemetry' ? <TelemetrySkeleton rows={count} /> : null}
    </div>
  );
}
