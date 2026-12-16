// Static, single-period AAC with an explicit continuous SegmentTimeline. Resolve sibling files only.
export function dashAudio(xml: string, url: string) {
  const fail = (): never => { throw Error('Unsupported DASH audio') }
  const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1]
  if (/<!|ContentProtection|BaseURL|presentationTimeOffset|xlink:href|SegmentList|SegmentBase|[\w-]+:Period/i.test(xml) ||
    attr(xml.match(/<MPD\s[^>]*>/)?.[0] ?? '', 'type') !== 'static') fail()
  const periods = xml.match(/<Period\b[^>]*>/g) ?? []
  if (periods.length !== 1 || !/^PT0(?:\.0+)?S$/.test(attr(periods[0], 'start') ?? 'PT0S')) fail()
  const audio = [...xml.matchAll(/<Representation\s([^>]+)>([\s\S]*?)<\/Representation>/g)].filter(m => /\bmimeType="audio\/mp4"/.test(m[1]))
  if (audio.length !== 1 || !/\bcodecs="mp4a\.40\.2"/.test(audio[0][1])) fail()
  const id = attr(' ' + audio[0][1], 'id') ?? fail()
  const template = audio[0][2].match(/<SegmentTemplate\s[^>]*>/)?.[0] ?? fail()
  const timeline = audio[0][2].match(/<SegmentTimeline>([\s\S]+?)<\/SegmentTimeline>/)?.[1] ?? fail()
  const scale = Number(attr(template, 'timescale') ?? 1)
  let index = Number(attr(template, 'startNumber') ?? 1), time = 0
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(scale) || scale < 1 || !/^[\w-]+$/.test(id)) fail()
  function file(pattern: string) {
    const name = pattern.replaceAll('$RepresentationID$', id).replaceAll('$Time$', String(time))
      .replace(/\$Number(?:%0([1-9])d)?\$/g, (_, width) => String(index).padStart(Number(width ?? 1), '0'))
    if (!/^[\w-]+\.(m4s|mp4)$/.test(name)) fail()
    return new URL(name, url).href
  }
  const initialization = file(attr(template, 'initialization') ?? fail())
  const media = attr(template, 'media') ?? fail()
  const segments = []
  if (timeline.replace(/<S\s[^>]*\/>/g, '').trim()) fail()
  for (const [s] of timeline.matchAll(/<S\s[^>]*\/>/g)) {
    const d = Number(attr(s, 'd')), r = Number(attr(s, 'r') ?? 0)
    if (Number(attr(s, 't') ?? time) !== time || !Number.isSafeInteger(d) || d <= 0 || d > scale * 12 ||
        !Number.isSafeInteger(r) || r < 0 || segments.length + r >= 10000) fail()
    for (let n = 0; n <= r; n++) {
      segments.push({ url: file(media), start: time / scale, end: (time + d) / scale })
      index++; time += d
      if (!Number.isSafeInteger(time) || time > scale * 86400) fail()
    }
  }
  if (!segments.length || new Set(segments.map(s => s.url)).size !== segments.length) fail()
  return { initialization, segments }
}
