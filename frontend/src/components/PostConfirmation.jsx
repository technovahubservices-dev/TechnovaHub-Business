import { useEffect, useRef } from 'react';

export default function PostConfirmation({ title, action, children, onConfirm, onCancel, pending }) {
  const dialog = useRef(null);
  useEffect(() => { if (!dialog.current.open) dialog.current.showModal(); }, []);

  return <dialog ref={dialog} className="post-confirmation" aria-labelledby="post-confirm-title" onCancel={(event) => { event.preventDefault(); if (!pending) onCancel(); }}>
    <h2 id="post-confirm-title">{title}</h2>
    <div className="post-confirm-body">{children}</div>
    <div className="button-row">
      <button className="button button-secondary" type="button" autoFocus disabled={pending} onClick={onCancel}>Cancel</button>
      <button className="button button-primary" type="button" disabled={pending} onClick={onConfirm}>{pending ? 'Waiting for Google…' : action}</button>
    </div>
  </dialog>;
}
