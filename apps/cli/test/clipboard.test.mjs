import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clipboardWatcher, copiesHere } from '../src/clipboard.mjs';

const osc = (text, end = '\x07') => `\x1b]52;c;${Buffer.from(text).toString('base64')}${end}`;
const watch = () => {
  const copied = [];
  return { copied, feed: clipboardWatcher((text) => copied.push(text)) };
};

test('a copy sent as OSC 52 goes to the clipboard, the output unchanged', () => {
  const { copied, feed } = watch();
  const output = `before${osc('你好 world')}after${osc('two', '\x1b\\')}`;
  assert.equal(feed(output), output);
  assert.deepEqual(copied, ['你好 world', 'two']);
});

test('a copy cut into pieces anywhere is still taken whole', () => {
  const output = `x${osc('a longer selection\nof two lines', '\x1b\\')}y${osc('end')}`;
  for (let cut = 1; cut < output.length; cut++) {
    const { copied, feed } = watch();
    feed(output.slice(0, cut));
    feed(output.slice(cut));
    assert.deepEqual(copied, ['a longer selection\nof two lines', 'end'], 'cut at ' + cut);
  }
});

test('a clipboard query and other sequences copy nothing', () => {
  const { copied, feed } = watch();
  feed('\x1b]52;c;?\x07\x1b]0;title\x07\x1b[31mred\x1b[0m\x1b]5');
  feed('3;x\x07');
  assert.deepEqual(copied, []);
});

test('copied on a Mac only, and not when ccdt runs in an SSH session', () => {
  assert.equal(copiesHere({ platform: 'darwin', env: {} }), true);
  assert.equal(copiesHere({ platform: 'darwin', env: { SSH_CONNECTION: '1 2 3 4' } }), false);
  assert.equal(copiesHere({ platform: 'win32', env: {} }), false);
  assert.equal(copiesHere({ platform: 'linux', env: {} }), false);
});
