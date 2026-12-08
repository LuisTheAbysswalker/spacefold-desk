import { useEffect, useRef, type RefObject } from 'react';

export type DismissReason = 'outside-click' | 'escape';

export interface UseDismissableLayerOptions {
  readonly open: boolean;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly onDismiss: (reason: DismissReason) => void;
  readonly dismissOnEscape?: boolean;
}

export function useDismissableLayer({
  open,
  containerRef,
  onDismiss,
  dismissOnEscape = true,
}: UseDismissableLayerOptions): void {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (!open) {
      return;
    }

    const handleMouseDown = (event: MouseEvent): void => {
      if (event.target instanceof Node && containerRef.current?.contains(event.target)) {
        return;
      }
      onDismissRef.current('outside-click');
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (event.key === 'Escape') {
        onDismissRef.current('escape');
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    if (dismissOnEscape) {
      document.addEventListener('keydown', handleKeyDown);
    }

    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      if (dismissOnEscape) {
        document.removeEventListener('keydown', handleKeyDown);
      }
    };
  }, [containerRef, dismissOnEscape, open]);
}
