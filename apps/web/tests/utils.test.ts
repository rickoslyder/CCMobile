import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCost, formatDate, formatTokens, truncate } from '../lib/utils';

test('web formatting utilities behave deterministically', () => {
  assert.equal(truncate('hello', 10), 'hello');
  assert.equal(truncate('hello world!', 8), 'hello...');
  assert.equal(formatTokens(42), '42');
  assert.equal(formatTokens(1500), '1.5k');
  assert.equal(formatTokens(2_500_000), '2.50M');
  assert.equal(formatCost(0.0025), '$0.0025');
  assert.equal(formatCost(1.5), '$1.50');
  assert.equal(formatDate(new Date()), 'just now');
});
