import test from 'node:test';
import assert from 'node:assert/strict';
import { indexJurisdictionScope } from './jurisdiction-scope.js';

test('jurisdiction scope follows explicit multi-parent relationships and nearest graph levels', () => {
  const graph = indexJurisdictionScope(
    ['US', 'StateA', 'TribalNation', 'CountyA', 'CityA'],
    [
      { id: 'US', parents: [] },
      { id: 'StateA', parents: ['US'] },
      { id: 'TribalNation', parents: ['US'] },
      { id: 'CountyA', parents: ['StateA'] },
      { id: 'CityA', parents: ['CountyA', 'TribalNation'] },
    ],
  );

  assert.deepEqual(graph.ancestors.get('CityA'), ['CityA', 'CountyA', 'TribalNation', 'StateA', 'US']);
  assert.equal(graph.isAncestor('US', 'CityA'), true);
  assert.equal(graph.isAncestor('TribalNation', 'CityA'), true);
  assert.equal(graph.isAncestor('TribalNation', 'CountyA'), false);
  assert.equal(graph.isAncestor('CityA', 'CityA'), false);
});

test('jurisdiction scope rejects omitted, unknown, and cyclic hierarchy entries', () => {
  assert.throws(
    () => indexJurisdictionScope(['US', 'City'], [{ id: 'US', parents: [] }]),
    /include every catalog jurisdiction/u,
  );
  assert.throws(
    () => indexJurisdictionScope(['US', 'City'], [{ id: 'US', parents: [] }, { id: 'City', parents: ['Unknown'] }]),
    /known jurisdictions and parent ids/u,
  );
  assert.throws(
    () => indexJurisdictionScope(['A', 'B'], [{ id: 'A', parents: ['B'] }, { id: 'B', parents: ['A'] }]),
    /contains a cycle/u,
  );
});
