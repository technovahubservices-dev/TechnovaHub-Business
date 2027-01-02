import assert from 'node:assert/strict';
import test from 'node:test';
import { formatGooglePostDescription } from '../services/googlePostGenerationService.js';
import { buildPromotionalCreativeDirection } from '../services/promotionalCreativeDirectionService.js';

const topicPlan = { family: 'EDUCATIONAL', topic: 'verified service guidance', format: 'educational guide' };
const verifiedContext = { category: 'Technology services', services: ['Website support', 'Business automation'] };

test('Google Post descriptions use readable plain-text headings, distinct points and a CTA within the platform limit', () => {
  const description = formatGooglePostDescription({
    intro: 'Use practical technology guidance to keep your business information useful and current.',
    points: [
      { heading: 'Accurate information', explanation: 'Keep verified business details updated.' },
      { heading: 'Better visibility', explanation: 'Choose relevant categories for the services you actually provide.' },
      { heading: 'Quality content', explanation: 'Share useful updates and photos that reflect the real business.' },
      { heading: 'Customer engagement', explanation: 'Give local customers a clear way to connect.' },
    ],
    cta: 'Learn More',
  });
  assert.match(description, /^Use practical technology guidance/);
  assert.match(description, /• Accurate information: Keep verified business details updated\./);
  assert.match(description, /• Better visibility:/);
  assert.match(description, /• Customer engagement:/);
  assert.match(description, /Learn More$/);
  assert.ok(description.length <= 1500);
  assert.doesNotMatch(description, /\*\*/);
});

test('long structured descriptions remain within the Google Post limit without losing the introductory sentence or CTA', () => {
  const description = formatGooglePostDescription({
    intro: 'A concise introduction grounded in the verified campaign context.',
    points: Array.from({ length: 5 }, (_, index) => ({ heading: `Verified point ${index + 1}`, explanation: 'A useful factual explanation '.repeat(12) })),
    cta: 'Contact Us',
  });
  assert.ok(description.length <= 1500);
  assert.match(description, /^A concise introduction/);
  assert.match(description, /Contact Us$/);
});

test('recent creative history changes the complete-poster concept and visual brief', () => {
  const first = buildPromotionalCreativeDirection({ topicPlan, verifiedContext, generationKey: 'weekly-slot-1' });
  const second = buildPromotionalCreativeDirection({
    topicPlan: { ...topicPlan, topic: 'verified service workflow' },
    verifiedContext,
    generationKey: 'weekly-slot-2',
    recentCreativeDirections: [first],
    recentTopics: [topicPlan.topic],
  });
  const firstSignature = `${first.concept}|${first.layoutFamily}`;
  const secondSignature = `${second.concept}|${second.layoutFamily}`;
  assert.notEqual(secondSignature, firstSignature);
  assert.match(second.variationBasis, /recent topics or visual concepts/);
});

