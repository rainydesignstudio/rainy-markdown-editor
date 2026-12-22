'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEditorControllerContext } from './AppProviders';
import { useEditingDrafts } from './EditingDrafts';
import { useUITranslation } from './UILocaleProvider';
import { Button } from './Button';
import { ButtonBar } from './ButtonBar';
import { ConfirmDialog } from './ConfirmDialog';
import { IconPopover } from './IconPopover';
import { signalLink, stateOf } from '../../core/browserLink';

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  return (
    <span className="font-mono tabular-nums">
      {seconds >= 3600 ? two(Math.floor(seconds / 3600)) + ':' : ''}
      {two(Math.floor(seconds / 60) % 60)}:{two(seconds % 60)}
    </span>
  );
}

export function AgentStatus() {
  const { t } = useUITranslation('shell');
  const c = useEditorControllerContext();
  const { agent, directory: root } = c;
  const drafts = useEditingDrafts();
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [error, setError] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const busy = useRef(false);
  const row = useRef<HTMLDivElement>(null);
  const [last, setLast] = useState<{ root: FileSystemDirectoryHandle; phase: typeof agent.phase } | null>(null);
  const leaving = agent.phase === 'idle';
  // Retain only the visible phase for the exit. Never retain access, a dialog
  // or a trigger from a different library. Child animations (ping/spin) loop.
  useLayoutEffect(() => {
    if (root && agent.phase !== 'idle') {
      setLast({ root, phase: agent.phase });
      return;
    }
    const transitions = row.current?.getAnimations?.();
    if (!transitions?.length) {
      setLast(null);
      return;
    }
    let cancelled = false;
    void Promise.allSettled(transitions.map((animation) => animation.finished)).then(() => {
      if (!cancelled) setLast(null);
    });
    return () => {
      cancelled = true;
    };
  }, [root, agent.phase]);
  const requested = (agent.phase === 'request' || agent.phase === 'draining') && !agent.approved;
  const conflict = drafts.find(
    (d) =>
      d.root === root && (d.kind === 'article-info' || (d.kind === 'media' && !d.objectId.startsWith('shared:'))),
  );
  useEffect(() => {
    setOpen(false);
    setDialog(requested);
    setError(false);
  }, [root, agent.generation, requested]);
  const phase = leaving ? (last?.root === root ? last.phase : null) : agent.phase;
  if (!root || !phase) return null;
  const act = async (action: string) => {
    if (!root || busy.current) return;
    busy.current = true;
    setError(false);
    setWaiting(true);
    try {
      if (action === 'approve') {
        if (conflict || c.handoffBusy()) throw Error();
        if (c.article.dirty && !(await c.saveCurrent({ handoff: true }))) throw Error();
        if (c.articleRef.current.dirty || c.handoffBusy()) throw Error();
      }
      if (c.directoryRef.current !== root || stateOf(root).generation !== agent.generation) return;
      await signalLink(root, action);
      setOpen(false);
      setDialog(false);
    } catch {
      setError(true);
    } finally {
      busy.current = false;
      setWaiting(false);
    }
  };
  const label = t('agent.' + phase);
  const pending = waiting || ['reconnecting', 'returning', 'draining'].includes(phase);
  const scope = agent.scope ?? 'legacy';
  const scopeLabel = t('agent.scope.' + scope, { count: agent.plan?.length ?? 0 });
  const statusDot = pending ? (
    <span
      aria-hidden="true"
      className="size-3 shrink-0 rounded-full border-2 border-current border-t-transparent motion-safe:animate-spin"
    />
  ) : (
    <span className="relative inline-flex size-2 shrink-0" aria-hidden="true">
      {agent.phase === 'active' ? (
        <span className="absolute inset-0 rounded-full bg-success opacity-60 motion-safe:animate-ping motion-reduce:hidden" />
      ) : null}
      <span
        data-phase={phase}
        className="relative size-2 rounded-full bg-warning-strong data-[phase=active]:bg-success data-[phase=review]:bg-danger"
      />
    </span>
  );
  const badge = (
    <span
      data-phase={phase}
      className="inline-flex shrink-0 items-center gap-2 rounded-full bg-hover px-2.5 py-1 text-xs font-medium data-[phase=active]:bg-success/10 data-[phase=active]:text-success data-[phase=review]:text-danger"
    >
      {statusDot}
      {label}
    </span>
  );
  return (
    <div
      key={phase === 'request' || phase === 'draining' ? 'request' : 'session'}
      ref={row}
      inert={leaving}
      aria-hidden={leaving || undefined}
      className="mode-picker transition-[opacity,translate] duration-200 ease-out starting:-translate-y-2 starting:opacity-0 aria-hidden:-translate-y-2 aria-hidden:opacity-0 aria-hidden:ease-in motion-reduce:transition-none md:mb-2"
    >
      <span className="sr-only" role="status">
        {label}
      </span>
      <IconPopover
        label={label}
        tooltip={leaving ? '' : label}
        icon={phase === 'review' ? 'warning' : 'link'}
        triggerVariant="preference"
        kind="dialog"
        open={open && !leaving}
        panelClassName="w-72 max-w-full max-h-96"
        triggerChildren={
          <>
            <span className="mode-copy min-w-0 truncate">{label}</span>
            {statusDot}
          </>
        }
        onToggle={() => setOpen((v) => !v)}
        onClose={() => setOpen(false)}
      >
        <div className="grid min-w-0 gap-3 p-2">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <strong className="min-w-0 max-w-full flex-auto wrap-anywhere font-heading text-base text-primary">
              {agent.agent}
            </strong>
            {badge}
          </div>
          <dl className="grid min-w-0 grid-cols-5 items-baseline gap-x-4 gap-y-2 border-y border-line py-3 text-xs">
            <dt className="col-span-2 text-muted">{t('agent.library')}</dt>
            <dd className="col-span-3 m-0 wrap-anywhere text-right font-medium">{root.name}</dd>
            <dt className="col-span-2 text-muted">{t('agent.scopeLabel')}</dt>
            <dd className="col-span-3 m-0 text-right">{scopeLabel}</dd>
            <dt className="col-span-2 text-muted">{t('agent.elapsed')}</dt>
            <dd className="col-span-3 m-0 text-right">
              {agent.grantedAt && open ? <Elapsed since={agent.grantedAt} /> : t('agent.notStarted')}
            </dd>
            <dt className="col-span-2 text-muted">{t('agent.lastWrite')}</dt>
            <dd className="col-span-3 m-0 text-right tabular-nums">
              {agent.writeUnknown
                ? t('agent.unknown')
                : agent.lastWriteAt
                  ? new Date(agent.lastWriteAt).toTimeString().slice(0, 8)
                  : t('agent.noWrite')}
            </dd>
          </dl>
          {error || agent.phase === 'review' || agent.phase === 'returning' ? (
            <p role="status" className="m-0 text-xs text-warning-strong">
              {t(
                error
                  ? requested
                    ? 'agent.retry'
                    : 'agent.returnFailed'
                  : agent.phase === 'review'
                    ? 'agent.reviewHint'
                    : 'agent.syncHint',
              )}
            </p>
          ) : null}
          <ButtonBar label={label} className="w-full">
            {requested ? (
              <Button
                className="w-full"
                icon="link"
                label={t('agent.inspect')}
                onClick={() => {
                  setOpen(false);
                  setDialog(true);
                }}
              />
            ) : (
              <Button
                className="w-full"
                icon="unlock"
                label={t('agent.take')}
                disabled={waiting || agent.phase === 'returning'}
                onClick={() => void act('return')}
              />
            )}
          </ButtonBar>
        </div>
      </IconPopover>
      {requested && dialog
        ? createPortal(
            <ConfirmDialog
              titleId="agent-handoff-title"
              title={t('agent.confirm', { agent: agent.agent })}
              eyebrow={root.name}
              onClose={() => {
                if (!waiting) void act('cancel');
              }}
              closeDisabled={waiting}
              cancel={{ label: t('common:actions.cancel'), disabled: waiting, onClick: () => void act('cancel') }}
              confirm={{
                label: waiting
                  ? t('agent.draining')
                  : conflict
                    ? t('agent.resolve')
                    : c.article.dirty
                      ? t('agent.save')
                      : t(scope === 'hold' ? 'agent.allowHold' : 'agent.allow'),
                icon: waiting ? 'clock' : conflict ? 'edit' : c.article.dirty ? 'save' : 'check',
                disabled: waiting,
                onClick: () => {
                  if (conflict) {
                    setDialog(false);
                    conflict.resume();
                  } else void act('approve');
                },
              }}
            >
              <div className="dialog-content text-sm text-secondary">
                <div className="mb-3 rounded-lg border border-line bg-list p-3">
                  <strong className="block text-sm text-primary">{scopeLabel}</strong>
                  <p className="mt-1 text-xs text-muted">{t('agent.explain.' + scope)}</p>
                  {scope === 'task' && (
                    <ol className="mt-2 grid max-h-40 list-decimal gap-1 overflow-auto pl-5 text-xs">
                      {agent.plan?.map((step) => (
                        <li key={step.requestId} className="wrap-anywhere">
                          {t('agent.operations.' + step.action)} · {step.target}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
                <p role="status">{error ? t('agent.retry') : conflict ? t('agent.draft') : t('agent.reason')}</p>
              </div>
            </ConfirmDialog>,
            document.body,
          )
        : null}
    </div>
  );
}
