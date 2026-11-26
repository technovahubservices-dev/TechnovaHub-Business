import { AlertCircle, Layers3 } from 'lucide-react';
import { Link } from 'react-router-dom';

export function Brand() {
  return <Link className="brand" to="/" aria-label="TechnovaHub Business home">
    <span className="brand-mark"><Layers3 size={22} /></span>
    <span className="brand-name">Technova<span>Hub</span><small>BUSINESS</small></span>
  </Link>;
}

export function PageHeading({ title, description, children }) {
  return <div className="page-heading"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{children && <div className="page-actions">{children}</div>}</div>;
}

export function Badge({ tone = 'neutral', children }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Notice({ tone = 'info', children, action }) {
  return <div className={`notice notice-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
    <AlertCircle size={17} aria-hidden="true" /><span>{children}</span>{action}
  </div>;
}

export function Field({ id, label, hint, children, ...inputProps }) {
  return <div className="field">
    <label htmlFor={id}>{label}</label>
    {children || <input id={id} aria-describedby={hint ? `${id}-hint` : undefined} {...inputProps} />}
    {hint && <small id={`${id}-hint`}>{hint}</small>}
  </div>;
}

export function EmptyState({ icon: Icon, title, description, children }) {
  return <div className="empty-state">
    <span className="empty-icon"><Icon size={24} aria-hidden="true" /></span>
    <h3>{title}</h3><p>{description}</p>{children}
  </div>;
}

