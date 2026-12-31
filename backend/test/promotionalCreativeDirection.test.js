import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPromotionalCreativeDirection } from '../services/promotionalCreativeDirectionService.js';
import { buildOpenAIImagePrompt } from '../services/googlePostGenerationService.js';

test('creative direction adapts to verified service context and rotates layouts deterministically', () => {
  const base = { topicPlan: { family: 'SERVICE_REPAIRS', topic: 'A practical way to approach appliance repair', format: 'service guidance' }, verifiedContext: { category: 'Appliance repair', services: ['Refrigerator repair'] } };
  const first = buildPromotionalCreativeDirection({ ...base, generationKey: 'slot-a' });
  const second = buildPromotionalCreativeDirection({ ...base, generationKey: 'slot-b' });
  assert.equal(first.verifiedCategory, 'Appliance repair');
  assert.deepEqual(first.verifiedSubjects, ['Refrigerator repair']);
  assert.notEqual(`${first.concept}:${first.composition}`, `${second.concept}:${second.composition}`);
  assert.match(first.exclusions, /split-screen/);
});

test('image prompt requests a visual background and leaves exact text to the backend', () => {
  const prompt = buildOpenAIImagePrompt({
    safetyPrefix: 'Create a polished square promotional background artwork only. Do not render any words, letters, numbers, captions, labels, UI text, watermarks, signatures, logos, brand marks, or typography; a trusted backend will add exact text and the original uploaded logo.',
    verifiedContext: { category: 'Dental clinic', services: ['Preventive care'] },
    imageDescription: 'A calm, credible clinical detail scene.',
    title: 'A clearer preventive care routine',
    content: 'A factual educational post.',
    topicPlan: { family: 'SERVICE_CARE', topic: 'A practical way to approach preventive care', format: 'service guidance' },
    generationKey: 'creative-test-slot',
  });
  assert.match(prompt, /Art direction:/);
  assert.match(prompt, /Do not render critical business text/);
  assert.match(prompt, /backend overlay/i);
  assert.match(prompt, /Do not use repetitive split-screen layouts/);
  assert.match(prompt, /watermarks/i);
  assert.match(prompt, /original uploaded logo/i);
});
