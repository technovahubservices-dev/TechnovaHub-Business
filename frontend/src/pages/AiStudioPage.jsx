import { useState } from 'react';
import { Save, Sparkles } from 'lucide-react';
import { Badge, EmptyState, Field, Notice, PageHeading } from '../components/ui';
import PostTargetFields from '../components/PostTargetFields';
import { useAuth, useDrafts, useGoogle } from '../hooks/contexts';
import { apiMessage } from '../services/api';
import { aiApi } from '../services/ai';
import { googleId } from '../services/googlePosts';

export default function AiStudioPage() {
  const { save } = useDrafts();
  const { activeWorkspace } = useAuth();
  const { selectedConnectionId } = useGoogle();
  const [target, setTarget] = useState({ business: null, account: null, location: null });
  const [description, setDescription] = useState('');
  const [format, setFormat] = useState('Business update');
  const [tone, setTone] = useState('Professional');
  const [content, setContent] = useState('');
  const [cta, setCta] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  async function generate() {
    setBusy(true); setMessage(null);
    const scope = activeWorkspace?.id && target.business?.id === activeWorkspace.id && selectedConnectionId && googleId(target.account) && googleId(target.location)
      ? { businessId: activeWorkspace.id, connectionId: selectedConnectionId, accountId: googleId(target.account), locationId: googleId(target.location) }
      : {};
    try { const result = await aiApi.generate({ description, contentType: format, tone, ...scope }); setContent(result.content); setCta(result.suggestedCta); }
    catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Gemini generation failed. Try again.'), code: error.response?.data?.code }); }
    finally { setBusy(false); }
  }
  async function saveDraft() {
    if (!content.trim()) return;
    try { await save({ title: `${format} · AI draft`, content: content.trim(), topicType: format === 'Offer announcement' ? 'OFFER' : format === 'Event promotion' ? 'EVENT' : 'STANDARD', image: null, scheduledAt: null, aiGenerated: true, suggestedCta: cta }); setMessage({ tone: 'success', text: 'Saved as a workspace draft. It has not been published.' }); }
    catch { setMessage({ tone: 'error', text: 'Unable to save the workspace draft.' }); }
  }
  return <><PageHeading title="AI Content Studio" description="Create a polished Google Business Profile draft with Gemini." />{message && <Notice tone={message.tone}>{message.text}</Notice>}<div className="editor-grid"><section className="card form-card stack-form"><div className="inline-title"><h2>Keyword context</h2><Badge tone="purple">Optional</Badge></div><p className="detail-text">Select the connected Google location to let generation use relevant Analytics search phrases. The draft remains internal until you save or publish it separately.</p><PostTargetFields target={target} onChange={setTarget} /><div className="inline-title"><h2>Content brief</h2><Badge tone="purple">Google Gemini</Badge></div><Field id="description" label="Business description"><textarea id="description" rows={7} maxLength={2000} placeholder="Describe your business, audience, or promotion…" value={description} onChange={(event) => setDescription(event.target.value)} /><span className="field-count">{description.length} / 2,000</span></Field><div className="field-row"><Field id="content-type" label="Content type"><select id="content-type" value={format} onChange={(event) => setFormat(event.target.value)}><option>Business update</option><option>Offer announcement</option><option>Event promotion</option><option>Review reply</option></select></Field><Field id="tone" label="Tone"><select id="tone" value={tone} onChange={(event) => setTone(event.target.value)}><option>Professional</option><option>Friendly</option><option>Conversational</option><option>Enthusiastic</option></select></Field></div><button className="button button-primary" disabled={busy || !description.trim()} onClick={generate}><Sparkles size={17} /> {busy ? 'Generating…' : content ? 'Regenerate content' : 'Generate content'}</button><p className="detail-text">Content is generated server-side through Gemini and remains a draft until you explicitly publish it from Posts.</p></section><section className="card dashboard-card"><div className="card-heading"><div><h2>Generation preview</h2><p>{format} · {tone}</p></div></div>{content ? <div className="stack-form"><Field id="generated-content" label="Generated content"><textarea id="generated-content" rows={10} maxLength={1500} value={content} onChange={(event) => setContent(event.target.value)} /><span className="field-count">{content.length} / 1,500</span></Field>{cta && <Notice tone="info">Suggested CTA: {cta}</Notice>}<div className="button-row"><button className="button button-primary" disabled={!content.trim()} onClick={saveDraft}><Save size={16} /> Save as draft</button><button className="button button-secondary" disabled={busy || !description.trim()} onClick={generate}><Sparkles size={16} /> Regenerate</button></div><p className="detail-text">Saved drafts appear in Posts under Drafts and are separate from published Google posts.</p></div> : <EmptyState icon={Sparkles} title="Generated content will appear here" description="Enter a brief and generate content with the configured Gemini model." />}</section></div></>;
}
