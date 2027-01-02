import { createHash } from 'node:crypto';

const stopWords = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'of', 'on', 'or', 'the', 'to', 'with']);
const clean = (value) => String(value ?? '').toLocaleLowerCase('en').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
const canonicalToken = (token) => ({ optimisation: 'optimization', optimising: 'optimizing' }[token] || token);
const tokens = (value) => clean(value).split(' ').map(canonicalToken).filter((token) => token.length > 1 && !stopWords.has(token));
const stableIndex = (seed, length) => {
  const text = String(seed ?? '0');
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = ((hash * 31) + text.charCodeAt(index)) >>> 0;
  return hash % Math.max(1, length);
};
const normalizeText = (value, max = 300) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const slug = (value, max = 54) => clean(value).replace(/\s+/g, '_').toUpperCase().slice(0, max) || 'GENERAL';
const list = (value) => Array.isArray(value) ? value : [];

export function normalizeSubject(value, max = 160) {
  return clean(normalizeText(value, max)).split(' ').map(canonicalToken).join(' ');
}

export function subjectKeyFor(type, value) {
  const subject = normalizeSubject(value);
  return subject ? `${String(type || 'BUSINESS').toUpperCase()}:${subject}` : '';
}

export function subjectsEquivalent(left, right) {
  const a = new Set(tokens(left));
  const b = new Set(tokens(right));
  if (!a.size || !b.size) return false;
  if (a.size === b.size && [...a].every((token) => b.has(token))) return true;
  let overlap = 0;
  for (const token of a) if (b.has(token)) overlap += 1;
  return overlap / Math.max(a.size, b.size) >= 0.8;
}

const FAMILY_PATTERNS = Object.freeze({
  PRODUCT: {
    label: 'Product focus',
    angles: ['A useful question to consider about {subject}', 'How customers can evaluate {subject}', 'A practical way to understand how {subject} works'],
    hooks: ['Start with the customer question behind the purchase.', 'The right choice becomes clearer when the use case comes first.'],
    structures: ['customer question -> useful context -> next step', 'use case -> practical consideration -> takeaway'],
    ctas: ['Consider which use case matters most before choosing.', 'Review the question this product should help answer.'],
    format: 'product explainer',
  },
  SERVICE: {
    label: 'Service guidance',
    angles: ['A practical way to approach {subject}', 'What to clarify before choosing {subject}', 'A useful customer question about {subject}', 'How {subject} works in practice', 'When {subject} may suit a customer need'],
    hooks: ['A clear service conversation starts with the customer need.', 'Before choosing a service, define the question it should answer.'],
    structures: ['customer need -> service context -> next step', 'common question -> useful explanation -> takeaway'],
    ctas: ['Clarify the need you want this service to address.', 'Write down the outcome you want to discuss first.'],
    format: 'service guidance',
  },
  CATEGORY: {
    label: 'Category education',
    angles: ['A practical lesson for people considering {subject}', 'A useful question in {subject}', 'How to make a clearer decision about {subject}'],
    hooks: ['A better decision often begins with a more specific question.', 'Useful education makes a category easier to understand.'],
    structures: ['decision point -> explanation -> practical check', 'question -> context -> next action'],
    ctas: ['Choose one question to investigate before taking the next step.', 'Use this check to make your next category decision clearer.'],
    format: 'educational guide',
  },
  AUDIENCE: {
    label: 'Audience guidance',
    angles: ['A practical consideration for {subject}', 'A useful business question for {subject}', 'A simple way to review a decision affecting {subject}'],
    hooks: ['Good guidance starts by understanding who the decision serves.', 'A practical next step should fit the people it is meant to help.'],
    structures: ['audience need -> useful context -> next step', 'practical situation -> decision check -> takeaway'],
    ctas: ['Start with the need of the people you want to help.', 'Review whether the next step fits your audience.'],
    format: 'audience tip',
  },
  BUSINESS: {
    label: 'Business education',
    angles: ['A practical question for a business reviewing {subject}', 'A useful way to learn from {subject}', 'A simple checklist related to {subject}'],
    hooks: ['A useful improvement often starts with a better question.', 'Small, clear checks make business decisions easier to review.'],
    structures: ['business question -> evaluation step -> takeaway', 'current situation -> practical check -> next action'],
    ctas: ['Write down the business question before choosing a next step.', 'Use one clear check to guide the decision.'],
    format: 'practical business tip',
  },
});

function itemFacts(item) {
  return [item?.name, item?.category, item?.description].map((value) => normalizeText(value, 240)).filter(Boolean);
}

function addCandidate(candidates, type, subject, facts, seed, subjectId = null) {
  const normalizedSubject = normalizeText(subject, 160);
  if (!normalizedSubject) return;
  const pattern = FAMILY_PATTERNS[type];
  const family = `${type}_${slug(normalizedSubject)}`.slice(0, 80);
  const verifiedFacts = [...new Set(facts.map((fact) => normalizeText(fact, 240)).filter(Boolean))];
  for (let angleIndex = 0; angleIndex < pattern.angles.length; angleIndex += 1) {
    const angle = pattern.angles[angleIndex].replace('{subject}', normalizedSubject);
    candidates.push({
      family,
      label: `${pattern.label}: ${normalizedSubject}`,
      verifiedFacts,
      topic: angle,
      subjectKey: subjectKeyFor(type, normalizedSubject),
      subjectId: subjectId ? String(subjectId) : null,
      subjectType: type,
      subjectLabel: normalizedSubject,
      angleKey: `${type}:${angleIndex}`,
      hook: pattern.hooks[stableIndex(`${seed}:${angleIndex}:hook`, pattern.hooks.length)],
      structure: pattern.structures[stableIndex(`${seed}:${angleIndex}:structure`, pattern.structures.length)],
      cta: pattern.ctas[stableIndex(`${seed}:${angleIndex}:cta`, pattern.ctas.length)],
      format: pattern.format,
    });
  }
}

export function deriveBusinessTopicCandidates({ businessContext = {}, slotKey = '0' } = {}) {
  const candidates = [];
  for (const product of list(businessContext.verifiedProducts)) addCandidate(candidates, 'PRODUCT', product?.name, itemFacts(product), `${slotKey}:product:${product?.name}`, product?._id || product?.id);
  for (const service of list(businessContext.services)) {
    const value = typeof service === 'string' ? service : service?.name;
    addCandidate(candidates, 'SERVICE', value, typeof service === 'string' ? [value] : itemFacts(service), `${slotKey}:service:${value}`, typeof service === 'string' ? null : service?._id || service?.id);
  }
  const categories = [businessContext.category, ...list(businessContext.additionalCategories)];
  for (const category of categories) addCandidate(candidates, 'CATEGORY', category, [category], `${slotKey}:category:${category}`);
  if (businessContext.targetAudience) addCandidate(candidates, 'AUDIENCE', businessContext.targetAudience, [businessContext.targetAudience], `${slotKey}:audience`);
  const description = normalizeText(businessContext.description, 180);
  if (description) addCandidate(candidates, 'BUSINESS', description, [description], `${slotKey}:description`);
  if (!candidates.length) addCandidate(candidates, 'BUSINESS', 'the business and its customers', [], `${slotKey}:fallback`);
  return candidates;
}

export function resolveBusinessTopicPlan({ slotKey, category, businessContext = {}, previousTopicFamilies = [], previousTopics = [], previousSubjectKeys = [], previousAngleKeys = [] } = {}) {
  const all = deriveBusinessTopicCandidates({ businessContext, slotKey });
  const usedFamilies = new Set(list(previousTopicFamilies).map((value) => String(value || '').toUpperCase()));
  const recentTopics = new Set(list(previousTopics).map((value) => clean(value)));
  const recentSubjects = list(previousSubjectKeys).map((value) => {
    const [type, ...subjectParts] = String(value || '').split(':');
    return { type: String(type || '').toUpperCase(), label: subjectParts.join(':') };
  }).filter((value) => value.type && value.label);
  const recentAngles = new Set(list(previousAngleKeys).map((value) => String(value || '').toLocaleLowerCase('en')).filter(Boolean));
  const primaryCandidates = all.filter((candidate) => ['PRODUCT', 'SERVICE'].includes(candidate.subjectType));
  const freshPrimaryAngles = primaryCandidates.filter((candidate) => !recentAngles.has(candidate.angleKey.toLocaleLowerCase('en')) && !recentTopics.has(clean(candidate.topic)));
  const subjectCandidates = primaryCandidates.length && freshPrimaryAngles.length ? primaryCandidates : all;
  const unusedSubjects = subjectCandidates.filter((candidate) => candidate.subjectKey && !recentSubjects.some((recent) => recent.type === candidate.subjectType && subjectsEquivalent(recent.label, candidate.subjectLabel)));
  const subjectPool = unusedSubjects.length ? unusedSubjects : subjectCandidates;
  const unusedFamilies = subjectPool.filter((candidate) => !usedFamilies.has(candidate.family));
  const familyPool = unusedFamilies.length ? unusedFamilies : subjectPool;
  const notRecentAngle = familyPool.filter((candidate) => !recentAngles.has(candidate.angleKey.toLocaleLowerCase('en')) && !recentTopics.has(clean(candidate.topic)));
  const pool = notRecentAngle.length ? notRecentAngle : familyPool;
  const requested = clean(category);
  const selected = pool[stableIndex(`${slotKey}:${requested}`, pool.length)] || pool[0];
  return { ...selected, requestedCategory: normalizeText(category, 80) || null };
}

export function normalizeGeneratedPostText(value) {
  return clean(value).slice(0, 6000);
}

export function generatedPostText(post) {
  if (typeof post === 'string') return normalizeGeneratedPostText(post);
  return normalizeGeneratedPostText([
    post?.title,
    post?.content,
    post?.suggestedCta,
    Array.isArray(post?.hashtags) ? post.hashtags.join(' ') : post?.hashtags,
  ].filter(Boolean).join(' '));
}

function jaccard(left, right) {
  const a = new Set(tokens(left));
  const b = new Set(tokens(right));
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

function shingles(value, size = 3) {
  const text = clean(value).replace(/\s+/g, ' ');
  const output = new Set();
  for (let index = 0; index <= text.length - size; index += 1) output.add(text.slice(index, index + size));
  return output;
}

function shingleSimilarity(left, right) {
  const a = shingles(left);
  const b = shingles(right);
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

export function calculateContentSimilarity(left, right) {
  const first = generatedPostText(left);
  const second = generatedPostText(right);
  if (!first || !second) return 0;
  if (first === second) return 1;
  return Math.max(jaccard(first, second), shingleSimilarity(first, second));
}

export async function findNearDuplicatePost(candidate, previousPosts = [], { semanticSimilarity, lexicalThreshold = 0.82, semanticThreshold = 0.88 } = {}) {
  const candidateText = generatedPostText(candidate);
  for (const previous of Array.isArray(previousPosts) ? previousPosts : []) {
    const lexical = calculateContentSimilarity(candidate, previous);
    let semantic = null;
    if (typeof semanticSimilarity === 'function') {
      try {
        const value = await semanticSimilarity(candidateText, generatedPostText(previous));
        semantic = Number.isFinite(Number(value)) ? Number(value) : null;
      } catch {
        semantic = null;
      }
    }
    if (lexical >= lexicalThreshold || (semantic !== null && semantic >= semanticThreshold)) return { duplicate: true, lexicalSimilarity: lexical, semanticSimilarity: semantic, previous };
  }
  return { duplicate: false };
}

export function validateGeneratedPostFacts(result, verifiedContext = {}) {
  const text = [result?.title, result?.content, result?.suggestedCta].filter(Boolean).join(' ');
  const prohibited = [
    /(?:₹|Rs\.?|INR\s*)\s*\d/i,
    /\$\s*\d/,
    /\b\d+\s*%\s*(?:off|discount|growth|increase|more)\b/i,
    /\b(?:guarantee|guaranteed|number\s*one|#1|best\s+in\s+the\s+market)\b/i,
    /\b(?:our|a)\s+(?:customer|client)\s+(?:said|says|testimonial)\b/i,
  ];
  if (prohibited.some((pattern) => pattern.test(text))) throw Object.assign(new Error('Generated content contains an unsupported commercial claim.'), { code: 'unsupported_generated_claim', status: 422 });
  const knownProducts = new Set(list(verifiedContext.verifiedProducts).map((item) => clean(typeof item === 'string' ? item : item?.name)).filter(Boolean));
  if (Array.isArray(result?.productReferences) && result.productReferences.some((reference) => !knownProducts.has(clean(reference)))) throw Object.assign(new Error('Generated content contains an unverified product reference.'), { code: 'unverified_product_reference', status: 422 });
  return true;
}

export function diversityPromptContext(topicPlan, previousPosts = []) {
  return {
    topicFamily: topicPlan?.family || 'GENERAL',
    topicLabel: topicPlan?.label || 'Selected business topic',
    topicAngle: topicPlan?.topic || '',
    hookDirection: topicPlan?.hook || '',
    structureDirection: topicPlan?.structure || '',
    ctaDirection: topicPlan?.cta || '',
    format: topicPlan?.format || 'educational post',
    verifiedFacts: topicPlan?.verifiedFacts || [],
    recentExamplesToAvoid: list(previousPosts).slice(0, 5).map((post) => ({ title: post?.title || '', content: String(post?.content || '').slice(0, 280), topic: post?.generationTopic || post?.aiGenerationMetadata?.topic || '' })),
  };
}

export function topicHash(value) {
  return createHash('sha256').update(String(value || '')).digest('hex');
}
