'use client';

import { useEffect, type FormEvent, type ReactNode } from 'react';

export interface AdminModalTokens {
  cardCls: string;
  subCardCls: string;
  mutedCls: string;
  secondaryCls: string;
  goldTextCls: string;
  inputCls: string;
}

export function getAdminModalTokens(darkMode: boolean): AdminModalTokens {
  return {
    cardCls: darkMode
      ? 'border-white/15 bg-[#17181C] text-[#F4F4F5]'
      : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111]',
    subCardCls: darkMode
      ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
      : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
    mutedCls: darkMode ? 'text-[#A1A1AA]' : 'text-[#666660]',
    secondaryCls: darkMode ? 'text-zinc-300' : 'text-zinc-600',
    goldTextCls: darkMode ? 'text-[#A1A1AA]' : 'text-[#666660]',
    inputCls: darkMode
      ? 'border-white/15 bg-[#0F1012] text-[#F4F4F5] placeholder:text-[#A1A1AA] focus:border-white'
      : 'border-[#D4D4D0] bg-[#FFFFFF] text-[#111111] placeholder:text-[#666660] focus:border-[#111111]',
  };
}

export interface AdminModalShellProps {
  open: boolean;
  darkMode?: boolean;
  layout?: 'modal' | 'drawer';
  ariaLabel: string;
  testId?: string;
  zIndexClassName?: string;
  maxWidthClassName?: string;
  panelClassName?: string;
  eyebrow?: ReactNode;
  eyebrowClassName?: string;
  title: ReactNode;
  headerExtra?: ReactNode;
  headerActions?: ReactNode;
  footerExtra?: ReactNode;
  error?: string | null;
  errorTestId?: string;
  onClose: () => void;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  onConfirm?: () => void;
  cancelLabel?: string;
  submitLabel?: string;
  submittingLabel?: string;
  submitting?: boolean;
  submitDisabled?: boolean;
  submitTestId?: string;
  submitClassName?: string;
  children: ReactNode;
}

export function AdminModalShell({
  open,
  darkMode,
  layout = 'modal',
  ariaLabel,
  testId,
  zIndexClassName = 'z-50',
  maxWidthClassName = 'max-w-2xl',
  panelClassName = '',
  eyebrow,
  eyebrowClassName,
  title,
  headerExtra,
  headerActions,
  footerExtra,
  error,
  errorTestId,
  onClose,
  onSubmit,
  onConfirm,
  cancelLabel = 'Hủy',
  submitLabel,
  submittingLabel,
  submitting = false,
  submitDisabled = false,
  submitTestId,
  submitClassName,
  children,
}: AdminModalShellProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;
  const t: AdminModalTokens =
    typeof darkMode === 'boolean'
      ? getAdminModalTokens(darkMode)
      : {
          cardCls:
            'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]',
          subCardCls:
            'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
          mutedCls: 'text-[var(--adm-text-muted)]',
          secondaryCls: 'text-[var(--adm-text-muted)]',
          goldTextCls: 'text-[var(--adm-text-muted)]',
          inputCls:
            'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]',
        };
  const hasEyebrow =
    eyebrow !== null &&
    eyebrow !== undefined &&
    eyebrow !== false &&
    (typeof eyebrow !== 'string' || eyebrow.trim().length > 0);
  const header = (
    <div
      className={
        layout === 'drawer'
          ? 'sticky top-0 z-10 flex shrink-0 items-start justify-between gap-3 border-b border-[var(--adm-border)] bg-inherit px-6 py-4'
          : 'flex items-start justify-between gap-3 border-b border-[var(--adm-border)] pb-4'
      }
    >
      <div className="min-w-0">
        {hasEyebrow ? (
          <p className={`ledger-eyebrow ${eyebrowClassName ?? t.goldTextCls}`}>
            {eyebrow}
          </p>
        ) : null}
        <h3 className={hasEyebrow ? 'mt-0.5 text-xl font-semibold tracking-tight' : 'text-xl font-semibold tracking-tight'}>
          {title}
        </h3>
        {headerExtra}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {headerActions}
        <button
          type="button"
          disabled={submitting}
          onClick={onClose}
          className="rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-xs font-medium text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-45"
        >
          Đóng
        </button>
      </div>
    </div>
  );

  const defaultSubmitCls =
    typeof darkMode === 'boolean'
      ? darkMode
        ? 'bg-[#FFFFFF] text-[#111111] hover:bg-zinc-200'
        : 'bg-[#111111] text-[#FFFFFF] hover:bg-zinc-800'
      : 'bg-[var(--adm-text)] text-[var(--adm-surface)] hover:opacity-90';
  const footer = submitLabel ? (
    <div
      className={
        layout === 'drawer'
          ? 'sticky bottom-0 z-10 flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--adm-border)] bg-inherit px-6 py-4'
          : 'mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--adm-border)] pt-4'
      }
    >
      <div>{footerExtra}</div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={submitting}
          onClick={onClose}
          className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-2 text-xs font-medium text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-45"
        >
          {cancelLabel}
        </button>
        <button
          type={onSubmit ? 'submit' : 'button'}
          onClick={onSubmit ? undefined : onConfirm}
          disabled={submitting || submitDisabled}
          data-testid={submitTestId}
          className={`rounded-xl px-5 py-2 text-xs font-semibold transition-colors disabled:opacity-45 ${submitClassName ?? defaultSubmitCls}`}
        >
          {submitting ? (submittingLabel ?? submitLabel) : submitLabel}
        </button>
      </div>
    </div>
  ) : null;

  if (layout === 'drawer') {
    const drawerCls = `adm-drawer-enter ml-auto flex h-full w-full ${maxWidthClassName} flex-col justify-between overflow-hidden border-l shadow-2xl ${t.cardCls} ${panelClassName}`;
    const drawerBody = (
      <div className="adm-modal-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5 [&>.px-6]:-mx-6 [&>.py-5]:-my-5">
        {children}
        {error ? (
          <p
            role="alert"
            data-testid={errorTestId}
            className="mt-4 rounded-xl border border-[#C81E1E]/35 bg-red-50 px-3.5 py-2.5 text-xs text-[#C81E1E] dark:bg-red-950/40 dark:text-red-200"
          >
            {error}
          </p>
        ) : null}
      </div>
    );
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        data-testid={testId}
        onClick={(e) => {
          if (e.target === e.currentTarget && !submitting) onClose();
        }}
        className={`fixed inset-0 ${zIndexClassName} flex justify-end bg-black/60 backdrop-blur-xs`}
      >
        {onSubmit ? (
          <form onSubmit={onSubmit} className={drawerCls}>
            {header}
            {drawerBody}
            {footer}
          </form>
        ) : (
          <div className={drawerCls}>
            {header}
            {drawerBody}
            {footer}
          </div>
        )}
      </div>
    );
  }

  const body = (
    <>
      {header}
      {children}
      {error ? (
        <p
          role="alert"
          data-testid={errorTestId}
          className="mt-4 rounded-xl border border-[#C81E1E]/35 bg-red-50 px-3.5 py-2.5 text-xs text-[#C81E1E] dark:bg-red-950/40 dark:text-red-200"
        >
          {error}
        </p>
      ) : null}
      {footer}
    </>
  );

  const shellCls = `max-h-[90vh] w-full ${maxWidthClassName} overflow-y-auto rounded-2xl border p-6 shadow-2xl ${t.cardCls} ${panelClassName}`;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      data-testid={testId}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
      className={`fixed inset-0 ${zIndexClassName} flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs`}
    >
      {onSubmit ? (
        <form onSubmit={onSubmit} className={shellCls}>
          {body}
        </form>
      ) : (
        <div className={shellCls}>{body}</div>
      )}
    </div>
  );
}
