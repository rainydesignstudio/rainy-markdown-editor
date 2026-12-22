import type { CSSProperties } from 'react';
import { getFormatSnapshot } from './runtime';

export function previewSurfaceStyle(dark = false, snapshot = getFormatSnapshot()): CSSProperties {
  const preview = snapshot.bundle.formatter.preview;
  return { backgroundColor: dark ? preview.dark.background : preview.light.background };
}

// A package's host bundle deliberately has no surface colours. Sample the
// canonical light preview only, never the dark rendition or the editor shell.
// Keep pasted styles and the copy payload untouched.
export function clipboardSurface(snapshot: ReturnType<typeof getFormatSnapshot>, lightDocument?: Document | null) {
  const preview = snapshot.bundle.formatter.preview;
  if (!snapshot.renderer) return { backgroundColor: preview.light.background, color: preview.color, colorScheme: '' };
  const paper = lightDocument?.body && lightDocument.defaultView?.getComputedStyle(lightDocument.body);
  const background = paper?.backgroundColor;
  return {
    backgroundColor: !background || background === 'transparent' || background === 'rgba(0, 0, 0, 0)' ? 'Canvas' : background,
    color: paper?.color || 'CanvasText',
    colorScheme: 'light',
  };
}

export function articlePreviewStyle(css: string, snapshot = getFormatSnapshot()): string {
  const preview = snapshot.bundle.formatter.preview;
  const font = preview.fontFamily ? `font-family:${preview.fontFamily};` : '';
  const surface = preview.stripThemeBackground ? '\narticle.article-preview,article.article-preview>.article-body{background:transparent;}' : '';
  return `:host{${font}color:${preview.color};}\n${css}${surface}`;
}


/** Resource hosts share policy; document viewport, source CSS and export geometry stay independent. */
export function resourcePreviewWidth(snapshot = getFormatSnapshot()) { return snapshot.configuration?.rendering.previewWidth ?? 'default'; }
export function resourcePreviewHostClass(snapshot = getFormatSnapshot(), framed = false) {
  return `min-h-full min-w-0 w-full ${framed ? `mx-auto rounded-lg shadow-panel ${resourcePreviewWidth(snapshot) === 'default' ? 'max-w-3xl' : ''}` : 'border-0'}`;
}
