"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { JOB_CHAT_HISTORY_LIMIT, JOB_CHAT_MESSAGE_LIMIT, type JobChatTurn } from "@nexushq/shared";
import { deleteJobChat, loadJobChat, sendJobChat } from "@/app/job-chat-actions";
import { Modal } from "@/components/ui";
import { HOSTED } from "@/lib/hosted";

export default function JobChat({ job, online, onClose }: {
  job: { id: string; title: string }; online: boolean; onClose: () => void;
}) {
  const [turns, setTurns] = useState<JobChatTurn[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const version = useRef(0);
  const alive = useRef(true);
  const log = useRef<HTMLDivElement>(null);
  const pending = turns.some((turn) => turn.status === "queued" || turn.status === "running");

  const refresh = useCallback(async () => {
    const requestVersion = version.current;
    try {
      const result = await loadJobChat(job.id);
      if (!alive.current || requestVersion !== version.current) return;
      if (result.ok) { setTurns(result.turns); setLoadError(""); } else setLoadError(result.error);
    } catch { if (alive.current && requestVersion === version.current) setLoadError("Could not load this conversation. Retry."); }
    finally { if (alive.current) setLoading(false); }
  }, [job.id]);

  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const poll = async () => {
      await refresh();
      if (!stopped) timer = setTimeout(poll, 4000);
    };
    void poll();
    return () => { stopped = true; alive.current = false; version.current++; clearTimeout(timer); };
  }, [refresh]);

  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [turns.length, turns[turns.length - 1]?.answer]);

  const send = async () => {
    if (!input.trim() || busy || pending) return;
    setBusy(true); setError(""); setConfirmDelete(false);
    try {
      const result = await sendJobChat(job.id, input);
      if (result.ok) { setInput(""); await refresh(); } else setError(result.error);
    } catch { setError("Message could not be saved. Please try again."); }
    finally { setBusy(false); }
  };

  const remove = async () => {
    if (!confirmDelete) { setConfirmDelete(true); return; }
    setBusy(true); setError(""); version.current++;
    try {
      const result = await deleteJobChat(job.id);
      version.current++;
      if (result.ok) { setTurns([]); setConfirmDelete(false); setInput(""); await refresh(); }
      else setError(result.error);
    } catch { setError("Conversation could not be deleted. Please try again."); }
    finally { setBusy(false); }
  };

  return <Modal open onClose={onClose} kicker="Private job discussion" title={job.title || "Discuss this job"} footer={
    <div className="row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
      <button className="btn sm ghost" disabled={busy || loading || !turns.length} onClick={remove}>
        {confirmDelete ? "Confirm delete conversation" : "Delete conversation"}
      </button>
      {confirmDelete && <button className="btn sm ghost" onClick={() => setConfirmDelete(false)}>Cancel delete</button>}
      <button className="btn sm ghost" onClick={onClose}>Close</button>
    </div>
  }>
    <p className="faint" style={{ marginTop: 0, fontSize: 13 }}>Ask whether to bid, what looks risky, or how the scope and budget fit your experience. Uses your profile and the saved listing. Replies use your Filter &amp; rank agent.</p>
    {loadError && <p className="err" role="alert">{loadError} <button className="btn sm ghost" onClick={() => void refresh()}>Retry</button></p>}
    <div ref={log} role="log" aria-label="Saved job conversation" aria-live="polite"
      style={{ maxHeight: "45vh", minHeight: 120, overflowY: "auto", display: "flex", flexDirection: "column", gap: 12, marginBottom: 16 }}>
      {loading ? <p className="faint">Loading saved conversation…</p> : !turns.length && <p className="faint">No messages yet. Your conversation is saved automatically and can be reopened from this listing.</p>}
      {turns.length >= JOB_CHAT_HISTORY_LIMIT && <p className="faint">Showing the latest {JOB_CHAT_HISTORY_LIMIT} messages.</p>}
      {turns.map((turn) => <div key={turn.id} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ padding: 12, borderRadius: 12, background: "var(--surface-2)", marginLeft: 24, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          <b>You</b><div>{turn.question}</div>
        </div>
        <div style={{ padding: 12, borderRadius: 12, border: "1px solid var(--border)", marginRight: 24, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          <b>AI adviser</b>
          {turn.status === "error" ? <div className="err">{turn.error || "Reply failed."} <button className="btn sm ghost" disabled={busy || pending} onClick={() => setInput(turn.question)}>Ask again</button></div> :
            <div>{turn.answer || (turn.status === "running" ? "Thinking…" : turn.status === "queued" ? "Queued for the worker…" : "No reply was saved.")}</div>}
        </div>
      </div>)}
    </div>
    {!online && <p className="faint">The worker is offline. You can read saved chats; start the worker to get replies.</p>}
    {HOSTED && <p className="faint">Open the local admin to send messages. Saved conversations are available here.</p>}
    {error && <p className="err" role="alert">{error}</p>}
    <form onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <label className="field"><span>Your question</span>
        <textarea className="input" rows={3} autoFocus maxLength={JOB_CHAT_MESSAGE_LIMIT} value={input}
          disabled={busy || loading || pending || !online || HOSTED}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Should I bid on this? What are the risks for me?" />
      </label>
      <div className="row-flex" style={{ marginTop: 8, gap: 8, justifyContent: "space-between" }}>
        <span className="faint" style={{ fontSize: 12 }}>{input.length}/{JOB_CHAT_MESSAGE_LIMIT}</span>
        <button type="submit" className="btn sm primary" disabled={busy || loading || !!loadError || pending || !online || HOSTED || !input.trim()}>
          {busy ? "Saving…" : pending ? "Waiting for reply…" : "Send"}
        </button>
      </div>
    </form>
  </Modal>;
}
