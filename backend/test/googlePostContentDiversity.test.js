import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateContentSimilarity,
  deriveBusinessTopicCandidates,
  findNearDuplicatePost,
  subjectsEquivalent,
  resolveBusinessTopicPlan,
  validateGeneratedPostFacts,
} from '../services/googlePostContentDiversity.js';
import { buildOpenAIImagePrompt, createGooglePostGenerationService } from '../services/googlePostGenerationService.js';
import Business from '../models/Business.js';
import ContentDraft from '../models/ContentDraft.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const scope = { workspace: 'workspace-dynamic', googleConnection: 'connection-dynamic', accountId: 'account-1', locationId: 'location-1', userId: '507f1f77bcf86cd799439703' };
const chain = (value) => ({ lean: async () => value });

const businesses = [
  { name: 'Spice Garden', category: 'Indian restaurant', services: ['Dine-in', 'Catering'], products: [], audience: 'local families', expected: ['Catering', 'Dine-in', 'Indian restaurant', 'local families'] },
  { name: 'Harbor Care Clinic', category: 'Primary care clinic', services: ['Preventive consultations', 'Vaccination appointments'], products: [], audience: 'patients and families', expected: ['Preventive consultations', 'Vaccination appointments', 'Primary care clinic', 'patients and families'] },
  { name: 'Northstar Home Goods', category: 'Home goods retailer', services: ['In-store advice'], products: [{ name: 'Linen storage baskets', category: 'Home organization', description: 'Woven storage for everyday spaces.' }], audience: 'home organizers', expected: ['Linen storage baskets', 'In-store advice', 'Home goods retailer', 'home organizers'] },
  { name: 'BrightPath Academy', category: 'Education center', services: ['Mathematics tutoring'], products: [{ name: 'Weekend study workbook', category: 'Learning materials', description: 'Practice material for guided study.' }], audience: 'students and parents', expected: ['Mathematics tutoring', 'Weekend study workbook', 'Education center', 'students and parents'] },
  { name: 'ClearLedger Advisory', category: 'Accounting firm', services: ['Bookkeeping support', 'Tax planning consultations'], products: [], audience: 'small business owners', expected: ['Bookkeeping support', 'Tax planning consultations', 'Accounting firm', 'small business owners'] },
];

function contextFor(business) {
  return {
    businessName: business.name,
    category: business.category,
    services: business.services,
    verifiedProducts: business.products,
    targetAudience: business.audience,
    description: `${business.name} provides verified support for its customers.`,
    visualStyle: 'clean, warm and professional',
    brandIdentity: `${business.name} identity`,
    brandAssets: ['approved wordmark asset'],
  };
}

test('dynamic topic planning supports five industries using only each business context', () => {
  const plans = businesses.map((business, index) => resolveBusinessTopicPlan({ slotKey: `business-${index}`, category: 'updates', businessContext: contextFor(business) }));
  assert.equal(plans.length, 5);
  plans.forEach((plan, index) => {
    assert.equal(businesses[index].expected.some((fact) => plan.topic.toLocaleLowerCase().includes(fact.toLocaleLowerCase())), true);
    assert.equal(businesses[index].expected.some((fact) => plan.verifiedFacts.some((verified) => verified.toLocaleLowerCase().includes(fact.toLocaleLowerCase()))), true);
    assert.doesNotMatch(`${plan.topic} ${plan.label}`, /NEXION|TRACK PULSE|TECHNO BIZ CONNECT|TechnovaHub/i);
  });
  const rotated = resolveBusinessTopicPlan({ slotKey: 'business-0', businessContext: contextFor(businesses[0]), previousTopicFamilies: [plans[0].family] });
  assert.notEqual(rotated.family, plans[0].family);
});

test('topic candidates distinguish businesses with products, services, categories and audience', () => {
  const productCandidates = deriveBusinessTopicCandidates({ businessContext: contextFor(businesses[2]), slotKey: 'retail' });
  assert.ok(productCandidates.some((candidate) => /Linen storage baskets/i.test(candidate.topic)));
  assert.ok(productCandidates.some((candidate) => /In-store advice/i.test(candidate.topic)));
  const serviceOnlyCandidates = deriveBusinessTopicCandidates({ businessContext: contextFor(businesses[0]), slotKey: 'restaurant' });
  assert.ok(serviceOnlyCandidates.every((candidate) => !/Linen storage baskets|Weekend study workbook/i.test(candidate.topic)));
});

test('unused verified services and products rotate before reusing a recent subject', () => {
  const context = contextFor({ name: 'Northstar Home Goods', category: 'Home goods retailer', services: ['In-store advice', 'Home organization consultation'], products: [{ name: 'Linen storage baskets', description: 'Woven storage for everyday spaces.' }], audience: 'home organizers' });
  const first = resolveBusinessTopicPlan({ slotKey: 'rotation-1', category: 'services', businessContext: context });
  const second = resolveBusinessTopicPlan({ slotKey: 'rotation-2', category: 'services', businessContext: context, previousSubjectKeys: [first.subjectKey], previousAngleKeys: [first.angleKey], previousTopics: [first.topic] });
  assert.notEqual(second.subjectKey, first.subjectKey);
  assert.ok(['SERVICE:in store advice', 'SERVICE:home organization consultation', 'PRODUCT:linen storage baskets'].includes(second.subjectKey));
});

test('single-service businesses vary the verified angle without inventing a second service', () => {
  const context = contextFor({ name: 'ClearLedger Advisory', category: 'Accounting firm', services: ['Bookkeeping support'], products: [], audience: 'small business owners' });
  const first = resolveBusinessTopicPlan({ slotKey: 'single-1', category: 'services', businessContext: context });
  const second = resolveBusinessTopicPlan({ slotKey: 'single-2', category: 'services', businessContext: context, previousSubjectKeys: [first.subjectKey], previousAngleKeys: [first.angleKey], previousTopics: [first.topic] });
  assert.equal(second.subjectKey, first.subjectKey);
  assert.notEqual(second.angleKey, first.angleKey);
  assert.match(second.topic, /Bookkeeping support/i);
  assert.doesNotMatch(second.topic, /tax planning|payroll|audit/i);
});

test('semantic subject duplicates normalize to the same subject', () => {
  assert.equal(subjectsEquivalent('Google Business Profile Optimization', 'google-business profile optimisation'), true);
  assert.equal(subjectsEquivalent('Bookkeeping support', 'Mathematics tutoring'), false);
  const plan = resolveBusinessTopicPlan({
    slotKey: 'semantic-history',
    category: 'services',
    businessContext: contextFor({ services: ['Google Business Profile Optimisation', 'Website accessibility review'] }),
    previousSubjectKeys: ['SERVICE:Google Business Profile Optimization'],
  });
  assert.equal(plan.subjectKey, 'SERVICE:website accessibility review');
});

test('subject history is isolated when a different workspace has similar history', () => {
  const workspaceA = contextFor(businesses[0]);
  const workspaceB = contextFor(businesses[4]);
  const priorA = resolveBusinessTopicPlan({ slotKey: 'tenant-a', businessContext: workspaceA, category: 'services' });
  const nextB = resolveBusinessTopicPlan({ slotKey: 'tenant-b', businessContext: workspaceB, category: 'services', previousSubjectKeys: [priorA.subjectKey], previousTopics: [priorA.topic] });
  assert.match(nextB.subjectLabel, /Bookkeeping|Tax planning/i);
  assert.doesNotMatch(nextB.topic, /Dine-in|Catering|Indian restaurant/i);
});

test('missing business context produces only controlled low-context candidates', () => {
  const candidates = deriveBusinessTopicCandidates({ businessContext: {}, slotKey: 'low-context' });
  assert.equal(candidates.every((candidate) => candidate.verifiedFacts.length === 0), true);
  assert.doesNotMatch(candidates.map((candidate) => candidate.topic).join(' '), /discount|guarantee|rating|best/i);
});

test('normalized similarity rejects repeated wording and supports optional semantic similarity', async () => {
  const previous = { title: 'A practical guide', content: 'Review the customer workflow before choosing a service.', suggestedCta: 'Review the workflow.' };
  const candidate = { title: 'A PRACTICAL GUIDE', content: 'Review the customer workflow before choosing a service.', suggestedCta: 'Review the workflow.' };
  assert.equal(calculateContentSimilarity(candidate, previous), 1);
  assert.equal((await findNearDuplicatePost(candidate, [previous])).duplicate, true);
  assert.equal((await findNearDuplicatePost({ title: 'Different words', content: 'A useful decision deserves a clear next step.' }, [previous], { semanticSimilarity: async () => 0.93 })).duplicate, true);
  assert.equal((await findNearDuplicatePost({ title: 'A new question', content: 'Consider a different customer education idea.' }, [previous])).duplicate, false);
});

test('fact validation rejects unsupported commercial claims without product-name hardcoding', () => {
  const context = { verifiedProducts: [{ name: 'Linen storage baskets', facts: ['Home organization'] }] };
  assert.equal(validateGeneratedPostFacts({ content: 'Linen storage baskets are part of home organization.' }, context), true);
  assert.throws(() => validateGeneratedPostFacts({ content: 'Our customer testimonial guarantees 50% more sales.' }, context), (error) => error.code === 'unsupported_generated_claim');
  assert.throws(() => validateGeneratedPostFacts({ content: 'Use a different product.', productReferences: ['Unknown item'] }, context), (error) => error.code === 'unverified_product_reference');
});

test('image prompts contain exact post content, tenant identity, verified facts and visual preferences', () => {
  const prompt = buildOpenAIImagePrompt({
    safetyPrefix: 'Create a square PNG.',
    verifiedContext: contextFor(businesses[2]),
    topicPlan: { topic: 'How customers can evaluate Linen storage baskets', label: 'Product focus: Linen storage baskets', format: 'product explainer' },
    imageDescription: 'A calm home organization scene using the approved product context.',
    title: 'Choose storage for the space you use',
    content: 'Compare how Linen storage baskets fit an everyday home organization need.',
  });
  assert.match(prompt, /Northstar Home Goods/);
  assert.match(prompt, /Linen storage baskets/);
  assert.match(prompt, /Choose storage for the space you use/);
  assert.match(prompt, /Compare how Linen storage baskets fit an everyday home organization need/);
  assert.match(prompt, /approved wordmark asset/);
  assert.doesNotMatch(prompt, /TechnovaHub|NEXION|TRACK PULSE|TECHNO BIZ CONNECT/i);
});

test('missing business information produces a neutral safe prompt', () => {
  const prompt = buildOpenAIImagePrompt({ safetyPrefix: 'Create a square PNG.', verifiedContext: {}, imageDescription: 'A simple professional visual.' });
  assert.match(prompt, /neutral, professional, category-appropriate branding/i);
  assert.doesNotMatch(prompt, /undefined|null|TechnovaHub|NEXION/i);
});

test('generation reads each workspace context and recent content through workspace-scoped loaders', async (t) => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  const workspaceByName = new Map([['workspace-a', 'Spice Garden'], ['workspace-b', 'ClearLedger Advisory']]);
  const contexts = new Map([['workspace-a', contextFor(businesses[0])], ['workspace-b', contextFor(businesses[4])]]);
  const calls = { context: [], catalog: [], preferences: [], recent: [] };
  const created = [];
  Business.findById = (workspace) => ({ select: () => chain({ businessName: workspaceByName.get(workspace), owner: 'owner-1' }) });
  ContentDraft.findOne = () => chain(null);
  ContentDraft.create = async (value) => { const draft = { _id: `draft-${created.length}`, ...value }; created.push(draft); return draft; };
  t.after(() => {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
    ContentDraft.create = originalDraftCreate;
  });
  const service = createGooglePostGenerationService({
    gemini: { model: 'gemini-test', generate: async (prompt) => JSON.stringify({ title: 'Context-specific post', content: prompt.includes('Spice Garden') ? 'Catering planning starts with the customer need.' : 'Bookkeeping support is easier to review with a clear question.', imageDescription: 'A context-specific verified visual.' }) },
    imageGenerator: { configured: true, model: 'image-test', generate: async ({ prompt }) => ({ buffer: png, model: 'image-test', prompt }) },
    driveMediaService: { uploadGeneratedImage: async ({ generationMetadata }) => ({ media: { _id: `media-${created.length}`, status: 'PENDING_REVIEW', generationMetadata } }) },
    businessContextLoader: async ({ workspace }) => { calls.context.push(workspace); return contexts.get(workspace); },
    catalogLoader: async ({ workspace }) => { calls.catalog.push(workspace); return contexts.get(workspace).verifiedProducts.map((item) => ({ kind: 'PRODUCT', ...item })); },
    workspacePreferencesLoader: async ({ workspace }) => { calls.preferences.push(workspace); return { businessContext: `Approved guidance for ${workspace}`, generationPreferences: { visualStyle: 'clean and professional' } }; },
    recentContentLoader: async ({ workspace }) => { calls.recent.push(workspace); return workspace === 'workspace-a' ? [{ content: 'A restaurant post', generationCategory: 'SERVICE_DINE_IN' }] : [{ content: 'An accounting post', generationCategory: 'SERVICE_BOOKKEEPING' }]; },
    weeklyModel: null,
  });
  const first = await service.generate({ ...scope, workspace: 'workspace-a', scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'tenant-a' });
  const second = await service.generate({ ...scope, workspace: 'workspace-b', scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'tenant-b' });
  assert.match(first.generationTopic, /Catering|Dine-in|Indian restaurant|local families/i);
  assert.match(second.generationTopic, /Bookkeeping|Tax planning|ClearLedger|Accounting|small business owners/i);
  assert.deepEqual(calls.context, ['workspace-a', 'workspace-b']);
  assert.deepEqual(calls.catalog, ['workspace-a', 'workspace-b']);
  assert.deepEqual(calls.preferences, ['workspace-a', 'workspace-b']);
  assert.deepEqual(calls.recent, ['workspace-a', 'workspace-b']);
  assert.doesNotMatch(JSON.stringify(created[0]), /ClearLedger|Tax planning/);
  assert.doesNotMatch(JSON.stringify(created[1]), /Spice Garden|Catering/);
  assert.ok(created[0].aiGenerationMetadata.subjectKey);
  assert.ok(created[1].aiGenerationMetadata.subjectKey);
  assert.notEqual(created[0].aiGenerationMetadata.subjectKey, created[1].aiGenerationMetadata.subjectKey);
});

async function withGenerationMocks(t, { previousPosts = [], geminiResponses } = {}) {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  let created;
  let calls = 0;
  Business.findById = () => ({ select: () => chain({ businessName: 'Sample Business', owner: 'owner-1' }) });
  ContentDraft.findOne = () => chain(null);
  ContentDraft.create = async (value) => { created = { _id: 'draft-diversity', ...value }; return created; };
  t.after(() => {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
    ContentDraft.create = originalDraftCreate;
  });
  const service = createGooglePostGenerationService({
    gemini: { model: 'gemini-test', generate: async () => geminiResponses[Math.min(calls++, geminiResponses.length - 1)] },
    recentContentLoader: async () => previousPosts,
    weeklyModel: null,
    contentRegenerationLimit: 2,
  });
  return { service, get calls() { return calls; }, get created() { return created; } };
}

test('manual generation retries a near duplicate within the bounded limit', async (t) => {
  const previous = { title: 'A practical workflow', content: 'Review the customer workflow before choosing a service.', suggestedCta: 'Review the workflow.' };
  const first = JSON.stringify({ title: previous.title, content: previous.content, suggestedCta: previous.suggestedCta, imageDescription: 'A workflow visual.' });
  const second = JSON.stringify({ title: 'A focused customer question', content: 'Consider how a new service fits the customer need.', suggestedCta: 'Review the service workflow.', imageDescription: 'A professional service visual.' });
  const harness = await withGenerationMocks(t, { previousPosts: [previous], geminiResponses: [first, second] });
  const draft = await harness.service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'diversity-retry' });
  assert.equal(harness.calls, 2);
  assert.equal(draft.generationCategory.startsWith('SERVICE_') || draft.generationCategory.startsWith('BUSINESS_'), true);
});

test('manual generation stops after bounded duplicate retries without creating a draft', async (t) => {
  const repeated = JSON.stringify({ title: 'A repeated guide', content: 'Review the customer workflow before choosing a service.', suggestedCta: 'Review the workflow.', imageDescription: 'A workflow visual.' });
  const harness = await withGenerationMocks(t, { previousPosts: [{ title: 'A repeated guide', content: 'Review the customer workflow before choosing a service.', suggestedCta: 'Review the workflow.' }], geminiResponses: [repeated, repeated, repeated] });
  await assert.rejects(() => harness.service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'diversity-exhausted' }), (error) => error.code === 'content_diversity_exhausted');
  assert.equal(harness.calls, 3);
  assert.equal(harness.created, undefined);
});
