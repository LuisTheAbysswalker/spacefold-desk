import { useEffect, useRef, type ReactElement, type ReactNode, type ReactPortal } from 'react';
import { createPortal } from 'react-dom';
import { SpacefoldButton } from './SpacefoldButton';

export interface SpacefoldModalProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly onClose: () => void;
  readonly busy?: boolean;
  readonly footer?: ReactNode;
  readonly maxWidthClass?: string;
  readonly children: ReactNode;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const openModalStack: symbol[] = [];

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter(
    (el) =>
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-hidden') !== 'true' &&
      el.closest('[hidden]') === null,
  );
}

export function SpacefoldModal({
  title,
  subtitle,
  onClose,
  busy = false,
  footer,
  maxWidthClass = 'max-w-lg',
  children,
}: SpacefoldModalProps): ReactPortal | ReactElement {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const modalTokenRef = useRef<symbol | null>(null);
  if (modalTokenRef.current === null) {
    modalTokenRef.current = Symbol('SpacefoldModal');
  }

  const onCloseRef = useRef(onClose);
  const busyRef = useRef(busy);
  onCloseRef.current = onClose;
  busyRef.current = busy;

  // Reference-counted modal-open flag for Electron sf-drag shielding + focus restore
  useEffect(() => {
    const token = modalTokenRef.current!;
    const previousActive =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    openModalStack.push(token);
    document.documentElement.setAttribute('data-sf-modal-open', 'true');

    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) {
      const bodyFocusables = bodyRef.current ? getFocusableElements(bodyRef.current) : [];
      const firstBodyFocusable = bodyFocusables.find(
        (el) => el.getAttribute('aria-label') !== '关闭弹窗',
      );
      if (firstBodyFocusable) {
        firstBodyFocusable.focus();
      } else {
        panel.focus();
      }
    }

    return () => {
      const idx = openModalStack.lastIndexOf(token);
      if (idx !== -1) {
        openModalStack.splice(idx, 1);
      }
      if (openModalStack.length === 0) {
        document.documentElement.removeAttribute('data-sf-modal-open');
      }
      if (previousActive && previousActive.isConnected) {
        previousActive.focus();
      }
    };
  }, []);

  // Keyboard handling: IME-safe Escape + busy guard + Tab/Shift+Tab focus trap
  useEffect(() => {
    const token = modalTokenRef.current!;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (openModalStack[openModalStack.length - 1] !== token) {
        return;
      }

      if (event.key === 'Escape') {
        if (event.isComposing || event.keyCode === 229) {
          return;
        }
        if (busyRef.current) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab') {
        const panel = panelRef.current;
        if (!panel) {
          return;
        }
        const focusables = getFocusableElements(panel);
        if (focusables.length === 0) {
          event.preventDefault();
          panel.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || active === panel || !panel.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !panel.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      aria-busy={busy || undefined}
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4 backdrop-blur-md"
      onMouseDown={(event) => {
        if (!busy && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`sf-popover w-full ${maxWidthClass} rounded-2xl border border-[var(--sf-border-strong)] shadow-sf-glass overflow-hidden flex flex-col max-h-[85vh] outline-none`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--sf-border-subtle)] px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-sf-text tracking-tight truncate">{title}</h2>
            {subtitle ? <p className="mt-0.5 text-xs text-sf-muted truncate">{subtitle}</p> : null}
          </div>
          <SpacefoldButton
            variant="ghost"
            size="xs"
            icon="closeX"
            aria-label="关闭弹窗"
            disabled={busy}
            onClick={() => {
              if (!busy) {
                onClose();
              }
            }}
          />
        </div>
        <div ref={bodyRef} className="overflow-y-auto px-5 py-4 flex-1">
          {children}
        </div>
        {footer ? (
          <div className="flex items-center justify-end gap-2 border-t border-[var(--sf-border-subtle)] px-5 py-3.5 bg-sf-recessed">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
