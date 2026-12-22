'use client';
import { createContext, useContext, useSyncExternalStore, type RefObject } from 'react';
import { inlineFormatShortcut } from '../lib/editor/inlineFormatting';
import { textHistoryShortcut } from '../lib/textInputHistory';
import { stateOf, subscribeLink, detached } from '../core/browserLink';
import { permits, type Action, type Phase } from '../core/access';
export const AgentPhaseContext = createContext<Phase>('idle');
export function useBlocked(action: Action = 'article') {
  return !permits(useContext(AgentPhaseContext), action);
}
export function useAgentState(root: FileSystemDirectoryHandle | null) {
  return useSyncExternalStore(
    (fn) => subscribeLink(root, fn),
    () => stateOf(root),
    () => detached,
  );
}

// A read-only textarea may omit beforeinput, while IME and menu edits may
// have no keydown. Listen before the document-level editor history handler.
export function watchAgentSourceEdits(source: RefObject<HTMLTextAreaElement | null>, notify: () => void) {
  const attempts = ['keydown', 'beforeinput', 'compositionstart', 'cut', 'paste', 'drop', 'dragover'];
  const capture = (event: Event) => {
    const field = source.current;
    if (event.defaultPrevented || !field || event.target !== field || !field.readOnly || field.disabled) return;
    if (event instanceof KeyboardEvent && !isSourceEditKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    // Accept the drop event without letting the browser navigate or import.
    if (event.type !== 'dragover' && !(event instanceof KeyboardEvent && event.repeat)) notify();
  };
  for (const type of attempts) window.addEventListener(type, capture, true);
  return () => {
    for (const type of attempts) window.removeEventListener(type, capture, true);
  };
}

function isSourceEditKey(event: KeyboardEvent) {
  const { key, ctrlKey, metaKey, altKey, shiftKey } = event;
  if (['Backspace', 'Delete'].includes(key) || (key === 'Insert' && shiftKey)) return true;
  if (event.getModifierState('AltGraph') && key.length === 1) return true;
  if (ctrlKey || metaKey) {
    return (
      !altKey &&
      (['v', 'x'].includes(key.toLowerCase()) || !!inlineFormatShortcut(event) || !!textHistoryShortcut(event))
    );
  }
  if (altKey && (event.code === 'KeyZ' || key.toLowerCase() === 'z')) return false;
  return key.length === 1 || ['Enter', 'Dead', 'Process'].includes(key) || event.keyCode === 229;
}
