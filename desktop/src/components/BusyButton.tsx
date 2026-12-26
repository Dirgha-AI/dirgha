/** Licensed under the Apache License, Version 2.0. */
import {
  forwardRef,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from "react";

export interface BusyButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "children"> {
  /** An actual in-flight operation, never a progress percentage estimate. */
  busy?: boolean;
  busyLabel?: ReactNode;
  children?: ReactNode;
  /** Errors remain owned by the operation's existing recovery presentation.
   * A submit form may instead own its operation through the form's onSubmit. */
  onAsync?: () => void | Promise<unknown>;
}

/**
 * Keep an activated async control focused while its request is pending.
 * Native disabled moves Chromium focus to body; aria-disabled plus a ref lock
 * blocks duplicate pointer/keyboard activation without stealing focus.
 * Genuine unavailability still belongs in the native `disabled` property.
 */
export const BusyButton = forwardRef<HTMLButtonElement, BusyButtonProps>(function BusyButton({
  busy = false,
  busyLabel,
  children,
  disabled,
  onAsync,
  type = "button",
  ...props
}, ref) {
  const [pending, setPending] = useState(false);
  const latest = useRef(onAsync);
  latest.current = onAsync;
  const lock = useRef<Promise<unknown> | null>(null);

  const activate = (event: MouseEvent<HTMLButtonElement>) => {
    if (onAsync === undefined) return;
    if (disabled || busy || lock.current !== null) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // Promise chaining also settles synchronous throws; presentation of a
    // rejected operation stays with the feature rather than inventing success.
    const attempt = Promise.resolve().then(() => latest.current?.());
    lock.current = attempt;
    setPending(true);
    const release = () => {
      if (lock.current !== attempt) return;
      lock.current = null;
      setPending(false);
    };
    void attempt.then(release, release);
  };

  return (
    <button
      ref={ref}
      type={type}
      {...props}
      disabled={disabled}
      aria-disabled={busy || pending || undefined}
      aria-busy={busy || pending || undefined}
      onClick={activate}
    >
      {busy || pending ? (busyLabel ?? children) : children}
    </button>
  );
});
