import test from 'node:test'
import assert from 'node:assert/strict'
import { effectiveRules, endpointUrl, protectTerms, validateRules } from '../src/shared/terms.mts'

const rule = { id: 'aws.token', language: 'en', domain: 'aws', mode: 'fixed', source: 'token', target: '令牌', enabled: true, caseSensitive: false }
const phrase = { ...rule, id: 'aws.access', source: 'access token', target: '访问令牌' }
const active = rules => effectiveRules([rule, phrase], { domains: ['aws'], rules })

test('longest whole term wins, protects literals and checks each marker once', () => {
  const masked = protectTerms('ACCESS TOKEN tokenization `token` https://example.org/token', active([]), 'en')
  assert.equal(masked.masked, '⟦T0⟧ tokenization ⟦T1⟧ ⟦T2⟧')
  assert.equal(masked.restore(masked.masked), '访问令牌 tokenization `token` https://example.org/token')
  assert.throws(() => masked.restore('⟦T0⟧ ⟦T0⟧ ⟦T1⟧ ⟦T2⟧'))
  assert.throws(() => masked.restore('⟦T0⟧'))
  assert.equal(protectTerms('token', active([]), 'ko').masked, 'token')
  assert.equal(protectTerms('認証情報です', [{ ...rule, source: '認証情報', language: 'ja' }], 'ja').masked, '⟦T0⟧です')
})

test('personal overrides and disables survive built-in revisions', () => {
  const personal = [{ ...phrase, target: '授权码' }, { ...rule, enabled: false }]
  const updated = [rule, phrase].map(r => ({ ...r, target: '新版' }))
  assert.deepEqual(effectiveRules(updated, { domains: ['aws'], rules: personal }), [personal[0]])
  assert.deepEqual(effectiveRules(updated, { domains: [], rules: personal }), [])
  assert.deepEqual(active(personal), [personal[0]])
  assert.throws(() => validateRules([rule, rule]))
  assert.throws(() => validateRules([{ ...rule, mode: 'html' }]))
  assert.ok(!('password' in validateRules([{ ...rule, password: 'ignored' }])[0]))
})

test('compatible endpoints preserve custom prefixes and reject insecure nonlocal URLs', () => {
  for (const suffix of ['', '/', '/v1', '/v1/', '/v1/chat/completions']) {
    assert.equal(endpointUrl('https://example.org/proxy' + suffix), 'https://example.org/proxy/v1/chat/completions')
  }
  assert.equal(endpointUrl('http://127.0.0.1:8000'), 'http://127.0.0.1:8000/v1/chat/completions')
  for (const url of ['http://example.org', 'file:///a', 'https://example.org/?token=a', 'https://user@example.org']) assert.throws(() => endpointUrl(url))
})
