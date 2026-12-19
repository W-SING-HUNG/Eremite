"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { MutationResult } from "@/app/_lib/mutation-result";
import { showToast } from "@/app/_components/ui/toast";
import { AlertDialog } from "@/app/_components/ui/dialog";

type MutationAction<T> = (data: FormData) => Promise<MutationResult<T>>;

export function MutationForm<T>({ action, className, id, onSuccess, onConflict, successMessage, confirmation, children }: {
  action: MutationAction<T>;
  className?: string;
  id?: string;
  onSuccess?: (value: T, form: HTMLFormElement) => void;
  onConflict?: () => void;
  successMessage?: string;
  confirmation?: string;
  children: (state: { pending: boolean; waiting: boolean }) => ReactNode;
}) {
  const pendingRef = useRef(false);
  const failureId = useId();
  const syncId = useId();
  const queuedObservation = useRef<AbortController | null>(null);
  const [queuedMessage, setQueuedMessage] = useState('');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; queuedObservation.current?.abort(); };
  }, []);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Extract<MutationResult<T>, { ok: false }> | null>(null);
  const [prepared, setPrepared] = useState<{form:HTMLFormElement;data:FormData}|null>(null);
  const [fatalError, setFatalError] = useState<Error | null>(null);

  if (fatalError) throw fatalError;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRef.current) return;
    const prepared = {form:event.currentTarget,data:new FormData(event.currentTarget)};
    if (confirmation) { setPrepared(prepared); return; }
    await apply({form:prepared.form});
  };

  const apply = async ({form,data}: {form:HTMLFormElement;data?:FormData}) => {
    if (pendingRef.current) return;
    setPrepared(null);
    pendingRef.current = true;
    setPending(true);
    setFailure(null);
    let result: MutationResult<T>;
    try {
      if (data) result = await action(data);
      else result = await action(new FormData(form));
      if (!mounted.current) return;
      if (!result.ok && result.waitForSync) {
        const observation = new AbortController();
        queuedObservation.current = observation;
        setQueuedMessage(result.message);
        setPending(false);
        result = await result.waitForSync(observation.signal);
        queuedObservation.current = null;
        if (!mounted.current || observation.signal.aborted) return;
        setQueuedMessage('');
      }
    } catch (error) {
      if (mounted.current) { setQueuedMessage(''); setFatalError(asError(error)); }
      return;
    } finally {
      pendingRef.current = false;
      if (mounted.current) setPending(false);
    }
    if (!result.ok) {
      setFailure(result);
      return;
    }
    try {
      if (successMessage) showToast({ title: successMessage, tone: "success" });
      onSuccess?.(result.value, form);
    } catch (error) {
      setFatalError(asError(error));
    }
  };

  return <><form className={className} id={id} onSubmit={submit} aria-busy={pending} aria-describedby={failure ? failureId : queuedMessage ? syncId : undefined}>
    {children({ pending: pending || Boolean(queuedMessage), waiting: Boolean(queuedMessage) })}
    {queuedMessage && <div className="mutation-feedback" id={syncId} role="status">{queuedMessage}</div>}
    {failure && <div className="mutation-feedback" id={failureId} role="alert">
      <span>{failure.message}</span>
      {failure.code === "conflict" && onConflict && <button className="quiet-button" type="button" onClick={onConflict}>载入最新内容</button>}
    </div>}
  </form>{confirmation && <AlertDialog open={Boolean(prepared)} onClose={() => setPrepared(null)} title="确认执行本机工具？" description={confirmation}>
    <div className="dialog-actions"><button type="button" data-dialog-initial-focus className="quiet-button" onClick={() => setPrepared(null)}>取消</button>
    <button type="button" className="primary-button" onClick={() => { if (prepared) void apply(prepared); }}>确认运行</button></div>
  </AlertDialog>}</>;
}

function asError(error: unknown) {
  return error instanceof Error ? error : new Error("Unexpected mutation failure.");
}
