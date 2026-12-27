import { describe, expect, it } from 'vitest';
import { DREAMING_AUTO_MIN_EVENTS, hasEnoughChangesForAutomaticDreaming } from '../src/dreaming-v2.js';

describe('automatic Dreaming threshold', () => {
  it('requires five events unless actionable maintenance needs attention', () => {
    const unit = { topicId: '', eventIds: ['1', '2', '3', '4'] };
    expect(DREAMING_AUTO_MIN_EVENTS).toBe(5);
    expect(hasEnoughChangesForAutomaticDreaming(unit)).toBe(false);
    expect(hasEnoughChangesForAutomaticDreaming({ ...unit, eventIds: [...unit.eventIds, '5'] })).toBe(true);
    expect(hasEnoughChangesForAutomaticDreaming({ ...unit, experienceIds: ['review'] })).toBe(true);
    expect(hasEnoughChangesForAutomaticDreaming(undefined, { terminalFailedJobs: 1 })).toBe(true);
    expect(hasEnoughChangesForAutomaticDreaming(undefined, { directoryNeedsInitOrReview: true })).toBe(true);
    expect(hasEnoughChangesForAutomaticDreaming(unit, { minEvents: 4 })).toBe(true);
    expect(hasEnoughChangesForAutomaticDreaming(undefined)).toBe(false);
  });
});
