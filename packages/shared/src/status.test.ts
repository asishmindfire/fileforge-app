import { describe, expect, it } from 'vitest';
import { canTransition, isTerminal } from './status.js';

describe('job status rules', () => {
  it.each([
    ['pending', 'processing'],
    ['processing', 'completed'],
    ['processing', 'failed'],
    ['pending', 'failed'],
    ['failed', 'pending'],
    ['processing', 'processing'],
  ] as const)('allows %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
  });

  it.each([
    ['completed', 'processing'],
    ['completed', 'pending'],
    ['completed', 'failed'],
    ['failed', 'processing'],
    ['failed', 'completed'],
    ['pending', 'completed'],
    ['pending', 'pending'],
  ] as const)('refuses %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });

  it('treats only completed as terminal', () => {
    expect(isTerminal('completed')).toBe(true);
    expect(isTerminal('failed')).toBe(false);
    expect(isTerminal('pending')).toBe(false);
    expect(isTerminal('processing')).toBe(false);
  });
});
