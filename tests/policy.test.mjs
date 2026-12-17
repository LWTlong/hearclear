import { test } from 'node:test'
import assert from 'node:assert/strict'
import { address, webUrl, isCommand, isMedia } from '../src/shared/policy.mts'

test('address bar accepts bare hosts; page navigation needs an explicit web URL', () => {
  assert.equal(address(' example.org/a '), 'https://example.org/a')
  assert.equal(address('http://127.0.0.1:4178/watch?mode=late'), 'http://127.0.0.1:4178/watch?mode=late')
  assert.equal(webUrl('example.org'), null)
  for (const raw of ['file:///C:/test', 'about:blank', 'javascript:alert(1)', 'data:text/html,x', 'https://u:p@example.org', 'bad input', '']) {
    assert.equal(address(raw), null)
    assert.equal(webUrl(raw), null)
  }
})

test('untrusted payloads must match the browser or media contract', () => {
  assert.ok(isCommand({ action: 'close', id: 2 }))
  for (const action of ['browser', 'cancelWorkflow', 'runWorkflow']) assert.ok(isCommand({ action }))
  assert.ok(isCommand({ action: 'launch', task: 'comfy', language: 'ja' }))
  for (const language of ['fr', null, 1, ['ko']]) assert.ok(!isCommand({ action: 'launch', task: 'comfy', language }))
  assert.ok(!isCommand({ action: 'launch', task: 'unknown' }))
  for (const obj of [null, {}, { action: 'read' }, { action: 'open', url: 42 }, { action: 'select', id: '1' }]) assert.ok(!isCommand(obj))
  const media = { seconds: 5, duration: null, playing: true, rate: 1, tracks: 0 }
  assert.ok(isMedia(media) && isMedia(null))
  for (const delta of [{ rate: NaN }, { duration: Infinity }, { tracks: -1 }, { seconds: '10' }, { playing: 1 }]) assert.ok(!isMedia({ ...media, ...delta }))
})
