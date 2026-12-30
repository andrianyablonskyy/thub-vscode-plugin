import * as assert from 'node:assert/strict';
import { treeItemAddress, treeItemBoardId, treeItemClient, treeItemForwardName, treeItemIndex, treeItemJobId, treeItemName } from '../../src/views/treeActions';

suite('tree actions', () => {
  test('reads endpoint indices from tree nodes and direct commands', () => {
    assert.equal(treeItemIndex({ index: 2 }), 2);
    assert.equal(treeItemIndex(1), 1);
    assert.equal(treeItemIndex({ index: 0 }), 0);
    assert.equal(treeItemIndex({ index: 1.5 }), undefined);
    assert.equal(treeItemIndex(undefined), undefined);
  });

  test('reads a copyable address from an endpoint node', () => {
    assert.equal(treeItemAddress({ address: '127.0.0.1:5001' }), '127.0.0.1:5001');
    assert.equal(treeItemAddress({ id: 'endpoint:hil%3A1:2:127.0.0.1%3A5001' }), '127.0.0.1:5001');
    assert.equal(treeItemAddress({ address: '  ' }), undefined);
    assert.equal(treeItemAddress(undefined), undefined);
  });

  test('recovers the selected resource and probe from tree-item ids', () => {
    const item = { id: 'endpoint:hil%3A1:2:127.0.0.1%3A5001', label: 'RTT · ST-Link 2' };
    assert.equal(treeItemClient(item), 'hil:1');
    assert.equal(treeItemIndex(item), 2);
    assert.equal(treeItemIndex({ id: 'endpoint:hil%3A1:0:127.0.0.1%3A5001' }), 0);
    assert.equal(treeItemName({ label: 'hil-1' }), 'hil-1');
    assert.equal(treeItemName({ label: { label: 'hil-2', highlights: [] } }), 'hil-2');
    assert.equal(treeItemName({ kind: 'board', board: { id: 'resource-123', name: 'hil-3' } }), 'hil-3');
    assert.equal(treeItemName({ id: 'resource-123', name: 'hil-4', type: 'hw' }), 'hil-4');
    assert.equal(treeItemBoardId({ id: 'board:resource-123', label: 'hil-3' }), 'resource-123');
    assert.equal(treeItemBoardId({ kind: 'board', board: { id: 'resource-456', name: 'hil-5' } }), 'resource-456');
    assert.equal(treeItemBoardId({ id: 'endpoint:hil-1:0:' }), undefined);
  });

  test('reads a job id from its row, its open log or as given', () => {
    assert.equal(treeItemJobId({ kind: 'job', job: { id: 'A-00042', state: 'FAILED' } }), 'A-00042');
    assert.equal(treeItemJobId({ id: 'job:M-00007', label: 'M-00007' }), 'M-00007');
    assert.equal(treeItemJobId({ scheme: 'thub-job', path: '/A-00042.log' }), 'A-00042');
    assert.equal(treeItemJobId('A-00042'), 'A-00042');
    for (const other of [undefined, '--help', '../x', { scheme: 'file', path: '/A-00042.log' }, { id: 'board:A-00042' }]){
      assert.equal(treeItemJobId(other), undefined);
    }
  });

  test('recovers forwarded service names without the tree label suffix', () => {
    assert.equal(treeItemClient({ id: 'forward:sil-1:Web%20UI' }), 'sil-1');
    assert.equal(treeItemForwardName({ id: 'forward:sil-1:Web%20UI' }), 'Web UI');
  });
});
