/** One library's browser permissions. File operations must enforce the same decision. */
export type Phase = 'idle' | 'request' | 'draining' | 'active' | 'reconnecting' | 'returning' | 'review';
export type Action =
  | 'read'
  | 'article'
  | 'theme'
  | 'template'
  | 'sharedAdd'
  | 'sharedDescribe'
  | 'sharedChange'
  | 'knowledge'
  | 'settings'
  | 'dependency';
export function protectedPhase(phase: Phase) {
  return phase !== 'idle' && phase !== 'request';
}
export function permits(phase: Phase, action: Action) {
  return (
    !protectedPhase(phase) ||
    ['read', 'theme', 'template', 'sharedAdd', 'sharedDescribe', 'knowledge'].includes(action)
  );
}

/** Match a fully resolved destination, never the label of the originating UI. */
export function fileAction(parts: readonly string[], intent: 'new' | 'replace' | 'remove'): Action {
  const [area, kind, name] = parts;
  if (area === 'themes') return intent === 'remove' ? 'dependency' : 'theme';
  if (area === 'snippets' || area === 'templates') return 'template';
  if (area === 'knowledge') return 'knowledge';
  if (area === 'shared' && (kind === 'image' || kind === 'file' || !kind)) {
    if (name === 'index.json' && intent !== 'remove') return 'sharedDescribe';
    return intent === 'new' ? 'sharedAdd' : 'sharedChange';
  }
  if (area === 'articles') return 'article';
  return 'settings';
}
