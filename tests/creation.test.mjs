import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { creativeWeights, creationPlan, editArguments, shotIndices, splitStory, validCreation } from '../src/shared/creation.mts'
import { assetShelf, readiness, storyCache } from '../src/main/creation.mts'
import { isCommand } from '../src/shared/policy.mts'

const motion = { mode: 'motion', source: randomUUID(), photo: randomUUID(), prompts: ['主角起跳扣篮'], size: 'portrait',
  seconds: 2, start: 0, anchor: null, audio: true, cpu: false, profile: 'compact', seed: 1 }

test('motion and pose preview use separate requirements and never take a path from the renderer', () => {
  const valid = opts => isCommand({ action: 'createClip', creation: { ...motion, ...opts } })
  assert.ok(valid({}))
  assert.ok(valid({ mode: 'pose', photo: undefined, prompts: [], audio: false }))
  for (const invalid of [{ photo: undefined }, { mode: 'pose' }, { prompts: [null] }, { start: NaN },
    { anchor: 1.1 }, { cpu: 1 }, { seconds: 120 }, { prompts: ['x'.repeat(481)] }, { size: '4K' },
    { prompt: 'hi', prompts: [] }, { source: '/tmp/private.mp4' }, { photo: 'https://example.org/x' }, { profile: 'custom' }]) {
    assert.equal(valid(invalid), false)
  }
})

test('motion windows include the boundary, keep exactly 16 frames/s and never exceed 33 frames', () => {
  for (const profile of ['compact', 'detail', 'native']) for (const seconds of [2, 4]) {
    const plan = creationPlan({ ...motion, profile, seconds })
    if (profile === 'native') {
      assert.deepEqual(plan.size, [480, 832])
      assert.equal(plan.frames, 17)
      assert.equal(plan.count, seconds)
    }
    assert.equal(plan.frames % 4, 1)
    assert.ok(plan.frames <= 33)
    assert.equal(plan.keep, plan.frames - 1)
    assert.equal(plan.count * plan.keep, seconds * 16)
    assert.ok(plan.size[0] < plan.size[1])
    assert.ok(plan.size.every(side => side % 16 === 0))
  }
})

test('a story has a bounded editable shot list, no lost beats and exact timeline duration', () => {
  assert.deepEqual(splitStory('   ', 15), [])
  for (const seconds of [15, 20, 30]) {
    const beats = Array.from({ length: 23 }, (_, i) => `动作${i}。`)
    const prompts = splitStory(beats.join(''), seconds)
    assert.equal(prompts.join('').replaceAll(' ', ''), beats.join(''))
    const story = { ...motion, mode: 'story', source: undefined, photo: undefined, audio: false, seconds, prompts }
    assert.ok(validCreation(story))
    assert.ok(!validCreation({ ...story, audio: true }))
    assert.ok(!validCreation({ ...story, profile: 'native' }))
    assert.ok(!validCreation({ ...story, prompts: prompts.slice(1) }))
    const { count, frames, keep } = creationPlan(story)
    assert.equal(count, prompts.length)
    assert.equal(count * keep, 16 * seconds)
    assert.ok(keep < frames && Number.isInteger(keep))
  }
})

test('a preview keeps its original story index, duration and seed, and cannot skip a motion window', () => {
  const full = { ...motion, mode: 'story', source: undefined, audio: false, seconds: 15, prompts: Array(8).fill('起跳') }
  const preview = { ...full, previewShot: 6 }
  assert.ok(validCreation(preview))
  assert.deepEqual(shotIndices(full), [0, 1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(shotIndices(preview), [6])
  assert.deepEqual(creationPlan(full), creationPlan(preview))
  assert.equal(creationPlan(preview).keep, 30)
  assert.ok(!validCreation({ ...motion, previewShot: 0 }))
  for (const previewShot of [-1, 8, null, 1.2, '2']) assert.ok(!validCreation({ ...full, previewShot }))
})

test('story preview is reusable per shot only in the same workspace with the same inputs', async () => {
  const engine = await mkdtemp(join(tmpdir(), 'hc-cache-'))
  const shelf = assetShelf()
  const full = { ...motion, mode: 'story', source: undefined, audio: false, seconds: 15, prompts: Array(8).fill('起跳') }
  const cache = (changes, workspace = shelf) => storyCache(workspace, { engine }, { ...full, ...changes })
  try {
    for (const [folder, name] of Object.values(creativeWeights)) {
      const dir = join(engine, 'models', folder)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, name), 'placeholder')
    }
    const file = join(engine, 'shot-3.mp4')
    const stub = Buffer.from('0000ftypisom00000000')
    await writeFile(file, stub)
    await cache({ previewShot: 3 }).store(3, file)
    assert.deepEqual(cache({}).read(3), stub)
    assert.equal(cache({}).read(4), undefined)
    assert.equal(cache({}, assetShelf()).read(3), undefined)
    assert.deepEqual(cache({ prompts: full.prompts.with(4, '转身') }).read(3), stub)
    for (const change of [{ prompts: full.prompts.with(3, '转身') }, { profile: 'detail' }, { seed: 9 }, { cpu: true },
      { photo: randomUUID() }, { size: 'landscape' }]) assert.equal(cache(change).read(3), undefined)
    const [folder, name] = creativeWeights.vace
    await utimes(join(engine, 'models', folder, name), 1, 1)
    assert.equal(cache({}).read(3), undefined)
    await writeFile(file, Buffer.concat([stub, Buffer.alloc(1024 ** 2)]))
    await cache({}).store(3, file)
    assert.equal(cache({}).read(3), undefined)
  } finally { await rm(engine, { recursive: true, force: true }) }
})

test('media selection validates kind, rejects changed files and never exposes the full path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hc-media-'))
  try {
    const path = join(root, '角色.png')
    await writeFile(path, 'first')
    const shelf = assetShelf()
    const asset = await shelf.select('photo', path)
    assert.equal(asset.name, '角色.png')
    assert.equal('path' in asset, false)
    assert.equal(await shelf.resolve('photo', asset.id), path)
    await assert.rejects(shelf.select('source', path))
    await assert.rejects(shelf.resolve('source', asset.id))
    await writeFile(path, 'changed')
    await assert.rejects(shelf.resolve('photo', asset.id))
    assert.match(readiness(undefined, 'motion'), /ComfyUI/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('edit plan maps only the optional source audio and trims on its own clock', () => {
  const args = editArguments(4, { start: 2.25, path: 'local file.mp4' })
  assert.ok(args.indexOf('-ss') > args.indexOf('shots.txt'))
  assert.equal(args[args.indexOf('-ss') + 1], '2.25')
  assert.ok(args.includes('1:a:0?'))
  assert.ok(!args.includes('1:v:0'))
  assert.ok(!editArguments(15).includes('-ss'))
})

test('AI storyboard is bound to the displayed provider, permits one question and validates shot count', async () => {
  const { validBrief, storyPrompt, parseStoryboard } = await import('../src/shared/story.mts')
  const brief = { host: 'localhost:9090', script: '他冲向球场。', seconds: 15, direction: '漫画', reply: '' }
  assert.ok(validBrief(brief, 'localhost:9090'))
  assert.ok(!validBrief(brief, undefined))
  assert.ok(!validBrief(brief, 'provider.example'))
  assert.ok(!storyPrompt({ ...brief, photo: 'private.jpg' }).includes('private.jpg'))
  const follow = JSON.stringify({ question: '主角穿什么？', shots: [] })
  assert.equal(parseStoryboard(follow, brief).question, '主角穿什么？')
  assert.throws(() => parseStoryboard(follow, { ...brief, reply: '红色球衣' }))
  assert.throws(() => parseStoryboard('{"shots":["单一镜头"]}', brief))
  const shots = Array(8).fill('红色球衣，起跳')
  assert.deepEqual(parseStoryboard(JSON.stringify({ shots }), brief), { question: '', shots })
})

test('only explicitly pinned character paths survive a new session and removing a pin keeps the photo', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  const root = await mkdtemp(join(tmpdir(), 'hc-cast-'))
  try {
    const file = join(root, 'cast.webp')
    await writeFile(file, 'cast test')
    const original = assetShelf(db)
    const asset = await original.select('photo', file)
    assert.deepEqual(assetShelf(db).saved(), [])
    assert.deepEqual(original.remember(asset.id, true), [asset])
    const reopened = assetShelf(db)
    assert.deepEqual(reopened.saved(), [asset])
    assert.equal(await reopened.resolve('photo', asset.id), file)
    assert.deepEqual(reopened.remember(asset.id, false), [])
    assert.equal(await reopened.resolve('photo', asset.id), file)
    assert.deepEqual(assetShelf(db).saved(), [])
  } finally { db.close(); await rm(root, { recursive: true, force: true }) }
})
