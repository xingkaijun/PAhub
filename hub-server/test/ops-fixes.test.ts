import test from 'node:test';
import assert from 'node:assert/strict';
import { debounceEditSave } from '../../lib/auto-save';
import { clearOwnSaves, isOwnChange, noteOwnSave } from '../../lib/own-saves';
import { toLobbyCards } from '../../components/lobby/lobbyModel';

test('edit saves wait for a pause in editing and run once', () => {
  let saves = 0, pending: (() => void) | undefined, cancelled = 0;
  const edits = debounceEditSave(() => saves++, 4000, ((fn: () => void) => { pending = fn; return 1; }) as any, (() => { cancelled++; }) as any);
  edits.touch(); edits.touch(); edits.touch();
  assert.equal(cancelled, 2, 'each new edit restarts the wait');
  pending!(); assert.equal(saves, 1);
  edits.touch(); edits.stop(); assert.equal(cancelled, 3);
});

test("own saves are not reported as other people's updates, for a limited time", () => {
  clearOwnSaves();
  noteOwnSave('p', ['d1'], false, 1000);
  assert.equal(isOwnChange('p', 'd1', ['status'], 2000), true);
  assert.equal(isOwnChange('p', 'd2', ['status'], 2000), false);
  assert.equal(isOwnChange('other', 'd1', ['status'], 2000), false);
  assert.equal(isOwnChange('p', 'd1', ['status'], 1000 + 16_000), false, 'old saves expire');
  noteOwnSave('p', [], true, 50_000);
  assert.equal(isOwnChange('p', 'any', ['project-data'], 51_000), true, 'own settings save fans out to every drawing');
  assert.equal(isOwnChange('p', 'any', ['status'], 51_000), false);
});

test('hall cards show the year on the update date', () => {
  const [card] = toLobbyCards([{ id: 'a', name: 'PG-VLEC-H2684', drawingCount: 4, approvedCount: 1, lastUpdated: '2026-03-05T10:00:00' }]);
  assert.equal(card.updated, '2026-03-05'); assert.equal(card.completion, 25);
});
