import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';

/**
 * The idea field (home hero and wizard step 1) is a textarea that shows the WHOLE prompt: it wraps and grows with the
 * text (up to the 600-character limit) instead of scrolling sideways or inside itself.
 */

/** Height that shows every line: the content height plus the borders (the box is border-box). */
export function fitHeight(el: { scrollHeight: number; offsetHeight: number; clientHeight: number }): number {
  return el.scrollHeight + (el.offsetHeight - el.clientHeight);
}

/** Resizes the textarea to its content on every value change and when its width changes (wrapping differs). */
export function useAutoGrow(value: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.height = 'auto';
      el.style.height = `${fitHeight(el)}px`;
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return; // our own height change: nothing to do
      width = el.clientWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [value]);
  return ref;
}

/** True when this key press should submit the form: Enter without Shift (Shift+Enter = new line), not while composing. */
export function enterSubmits(e: { key: string; shiftKey: boolean; isComposing?: boolean; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.altKey;
}

/** onKeyDown for the idea textarea: Enter submits its form (the same as the submit button), Shift+Enter breaks the line. */
export function submitOnEnter(e: KeyboardEvent<HTMLTextAreaElement>): void {
  if (!enterSubmits({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, altKey: e.altKey })) return;
  e.preventDefault();
  e.currentTarget.form?.requestSubmit();
}
