import type { ComponentPropsWithRef, ReactNode } from 'react';
import { ContentIcon, type ContentIconName } from './ContentIcon';

export type ButtonVariant = 'quiet' | 'primary' | 'danger';

const variants: Record<ButtonVariant, string> = {
  quiet: 'button button-quiet',
  primary: 'button button-primary',
  danger: 'button button-danger',
};

export type ButtonProps = ComponentPropsWithRef<'button'> & {
  variant?: ButtonVariant;
  icon?: ContentIconName;
  label?: ReactNode;
  disabledReason?: 'agent';
};

export function Button({ disabledReason, variant = 'quiet', icon, label, type = 'button', className, children, ...props }: ButtonProps) {
  const classes = className ? `${variants[variant]} ${className}` : variants[variant];
  // Native disabled controls swallow activation. Only a sole agent block
  // gets a focusable explanation target; the underlying action stays disabled.
  if (disabledReason && !props.disabled) return (
    <span role="button" aria-disabled="true" data-disabled-reason={disabledReason} aria-describedby="agent-disabled-description" aria-label={props['aria-label']} tabIndex={0} className={classes}>
      <button {...props} type="button" disabled aria-hidden="true" className="contents">{icon ? <ContentIcon name={icon}/> : null}</button>
      {label ?? children}
    </span>
  );
  return <button {...props} type={type} className={classes}>{icon ? <ContentIcon name={icon} /> : null}{label ?? children}</button>;
}
