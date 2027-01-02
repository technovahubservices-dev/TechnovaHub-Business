import { createHash } from 'node:crypto';

const normalize = (value, max = 240) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const genericSubjects = new Set(['general', 'general services', 'your verified business services']);
const indexFor = (seed, length) => Number.parseInt(createHash('sha256').update(String(seed || 'creative')).digest('hex').slice(0, 8), 16) % length;

const DIRECTIONS = Object.freeze({
  'product explainer': [
    { concept: 'single hero product study', composition: 'one clear hero subject with restrained detail callouts and generous negative space', textPlacement: 'top-left' },
    { concept: 'material and use-case showcase', composition: 'a tactile close view with one supporting context element and a calm editorial frame', textPlacement: 'top-right' },
  ],
  'service guidance': [
    { concept: 'editorial service moment', composition: 'a relevant real-world service scene with one focal action, layered depth and no stock office tableau', textPlacement: 'top-left' },
    { concept: 'process detail', composition: 'a close-up of the service process or tools with a clear focal point and subtle supporting geometry', textPlacement: 'bottom-left' },
  ],
  'educational guide': [
    { concept: 'visual explanation', composition: 'a single metaphor or clearly staged subject that explains the topic without a card grid or split screen', textPlacement: 'top-right' },
    { concept: 'focused field note', composition: 'an observational editorial image with one strong subject, deliberate whitespace and a quiet information hierarchy', textPlacement: 'top-left' },
  ],
  'audience tip': [
    { concept: 'audience-centered moment', composition: 'a credible situation relevant to the verified audience, focused on one human action rather than generic posed office photography', textPlacement: 'top-left' },
    { concept: 'practical context scene', composition: 'a natural, context-rich scene with a distinct focal subject and open space for readable overlay text', textPlacement: 'top-right' },
  ],
  'practical business tip': [
    { concept: 'strategic visual metaphor', composition: 'a refined metaphor or concrete business detail with editorial depth, not a dashboard, split screen or information card', textPlacement: 'top-right' },
    { concept: 'decision moment', composition: 'one clear decision or workflow moment using credible objects and strong visual hierarchy', textPlacement: 'top-left' },
  ],
});

const fallback = [
  { concept: 'focused editorial scene', composition: 'one relevant focal subject, balanced negative space and a polished editorial composition', textPlacement: 'top-left' },
  { concept: 'contextual detail study', composition: 'a close, relevant detail with layered depth and restrained supporting elements', textPlacement: 'top-right' },
];
const LAYOUT_FAMILIES = Object.freeze(['premium-editorial', 'modern-luxury', 'bold-commercial', 'minimal-professional', 'creative-agency']);

export function buildPromotionalCreativeDirection({ topicPlan = {}, verifiedContext = {}, generationKey = '', recentCreativeDirections = [], recentTopics = [] } = {}) {
  const format = normalize(topicPlan.format, 80).toLocaleLowerCase('en');
  const choices = DIRECTIONS[format] || fallback;
  const recent = (Array.isArray(recentCreativeDirections) ? recentCreativeDirections : [])
    .map((item) => ({ concept: normalize(item?.concept, 120), layoutFamily: normalize(item?.layoutFamily, 80), topic: normalize(item?.topic, 180) }))
    .filter((item) => item.concept || item.layoutFamily || item.topic);
  for (const topic of (Array.isArray(recentTopics) ? recentTopics : []).map((item) => normalize(item, 180)).filter(Boolean)) {
    if (!recent.some((item) => item.topic === topic)) recent.push({ concept: '', layoutFamily: '', topic });
  }
  const directionOptions = choices.map((choice, index) => ({ choice, index, key: `${choice.concept}|${LAYOUT_FAMILIES[index % LAYOUT_FAMILIES.length]}` }));
  const unusedDirections = directionOptions.filter((item) => !recent.some((entry) => entry.concept === item.choice.concept && (!entry.topic || entry.topic !== topicPlan.topic)));
  const directionPool = unusedDirections.length ? unusedDirections : directionOptions;
  const selected = directionPool[indexFor(`${generationKey}:${topicPlan.family}:${topicPlan.topic}`, directionPool.length)]?.choice || choices[0];
  const verifiedCategory = normalize(verifiedContext.category, 120);
  const unusedLayouts = LAYOUT_FAMILIES.filter((layout) => !recent.some((entry) => entry.layoutFamily === layout && entry.topic !== topicPlan.topic));
  const layoutPool = unusedLayouts.length ? unusedLayouts : LAYOUT_FAMILIES;
  const layoutFamily = layoutPool[indexFor(`${generationKey}:layout:${verifiedCategory}:${selected.concept}`, layoutPool.length)];
  const services = (Array.isArray(verifiedContext.services) ? verifiedContext.services : [])
    .map((item) => normalize(typeof item === 'string' ? item : item?.name, 100))
    .filter((item) => item && !genericSubjects.has(item.toLocaleLowerCase('en'))).slice(0, 4);
  return {
    ...selected,
    layoutFamily,
    format: format || 'educational post',
    verifiedCategory,
    verifiedSubjects: services,
    palette: 'Use a restrained, industry-appropriate palette derived from the verified visual style; maintain strong contrast and avoid default blue corporate gradients.',
    typography: 'Reserve a clean, uncluttered safe area for backend-rendered text; use visual hierarchy rather than AI-rendered words, labels or fake UI.',
    exclusions: 'Do not use repetitive split-screen layouts, oversized headline strips, generic person-at-desk photography, card grids, fake logos, invented text, contact details, prices or unsupported claims.',
    variationBasis: `Selected verified subject: ${normalize(topicPlan.subjectLabel, 160) || 'business context'}; selected angle: ${normalize(topicPlan.angleKey, 80) || 'fresh angle'}. Avoid these recent topics or visual concepts: ${recent.slice(0, 8).map((item) => [item.topic, item.concept, item.layoutFamily].filter(Boolean).join(' / ')).join('; ') || 'No recent creative history is available.'}`,
  };
}
