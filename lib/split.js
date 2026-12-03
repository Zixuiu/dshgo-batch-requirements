/**
 * Rule-based requirement splitting, ported from the newer batch-requirements
 * bundle's client half.
 *
 * The rule pass is the draft: it recognises the list markers people actually
 * write, including the ordinal spellings with no classifier ("第一、", "第一，",
 * "第一."), and splits one line that packs several items ("第一、A；第二、B").
 * Two guards keep prose intact: a circled digit inside a sentence is a
 * reference, not a list, and "第一、第二、第三" names items without saying
 * anything about them, so it stays one sentence instead of three empty needs.
 */

/** One circled digit, used both as a marker and as an inline split point. */
const CIRCLED = /[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]/

/** A 第N delimiter marker anywhere in a line, for inline enumerations. */
const INLINE_ORDINAL = /第\s*[一二三四五六七八九十百千0-9]{1,4}\s*(?:[点条项章节个种类]|[、，,.．:：])/g

/**
 * The list markers this splitter recognises.
 *
 * Each entry says how much of the matched line survives:
 * - `all` — the whole line is the payload (第N点：…, which reads fine with its
 *   ordinal kept, because that is how the person wrote the requirement).
 * - `rest` — the trailing capture group (numbered, CJK ordinal, bullet, heading).
 * - `circled` — group 2 (the text after the circled digit).
 * - `label` — group 1 plus group 2 (【标签】正文).
 */
const MARKERS = [
  // Markdown 表格行：| 编号 | 板块 | 具体干嘛 | ... 或 编号 | 板块 | 具体干嘛 | ...
  // 至少两个 | 分隔符，分隔行 ---|---|---|---|--- 不算，会被下面的空-payload 过滤掉
  { re: /^\s*[^|\n-][^|\n]*(?:\s*\|\s*[^|\n]+){2,}\s*\|?\s*$/, keep: 'all' },
  // 第N with a classifier (第一点：) and with only a delimiter (第一、)
  { re: /^\s*第\s*[一二三四五六七八九十百千0-9]{1,4}\s*(?:[点条项章节个种类]|[、，,.．:：])/, keep: 'all' },
  { re: /^\s*(?:\d{1,3}[.)、．:：]|[（(]\s*\d{1,3}\s*[）)]|\[\s*\d{1,3}\s*\])\s*(.*)$/, keep: 'rest' },
  { re: /^\s*(?:[一二三四五六七八九十百]{1,3}\s*[、.．:：])\s*(.*)$/, keep: 'rest' },
  { re: /^\s*([①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])\s*(.*)$/, keep: 'circled' },
  { re: /^\s*[-*•·+]\s+(.*)$/, keep: 'rest' },
  { re: /^\s*#{2,6}\s+(.*)$/, keep: 'rest' },
  { re: /^\s*【([^】]{1,20})】\s*(.*)$/, keep: 'label' },
]

/**
 * Read the payload of one list marker, or null when the line is not a marker.
 *
 * @param {string} line - one line of the requirements text.
 * @returns {string|null} the payload, or null when the line opens no item.
 */
export function markerPayload(line) {
  for (const marker of MARKERS) {
    const match = marker.re.exec(line)
    if (match === null) continue
    if (marker.keep === 'all') return String(line).trim()
    if (marker.keep === 'circled') return (match[2] || '').trim()
    if (marker.keep === 'label') {
      const label = (match[1] || '').trim()
      const rest = (match[2] || '').trim()
      return rest.length > 0 ? `${label}：${rest}` : label
    }
    return (match[1] || '').trim()
  }
  return null
}

/**
 * True when the line opens a new list item.
 *
 * @param {string} line - one line of the requirements text.
 * @returns {boolean} whether the line is a list marker.
 */
export function isMarker(line) {
  return markerPayload(line) !== null
}

/**
 * The visual indent of one line, counting a tab as four columns.
 *
 * Used only to compare nesting depth, never as a pixel measure, so the exact
 * tab width does not matter as long as it is consistent.
 *
 * @param {string} line - one line.
 * @returns {number} the indent in columns.
 */
export function indentOf(line) {
  let columns = 0
  for (const char of String(line)) {
    if (char === ' ') columns += 1
    else if (char === '\t') columns += 4
    else break
  }
  return columns
}

/**
 * The text one piece keeps after its own marker; '' when it carries none.
 *
 * @param {string} piece - one inline piece.
 * @returns {string} the payload text.
 */
export function inlinePayload(piece) {
  return String(piece)
    .replace(/^\s*第\s*[一二三四五六七八九十百千0-9]{1,4}\s*(?:[点条项章节个种类]\s*[：:、.．，,]?|[、，,.．:：])\s*/, '')
    .replace(/^\s*[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]\s*/, '')
    .trim()
}

/**
 * Split a line that packs several separate items, such as
 * `①登录 ②订单 ③首页` or `第一、登录；第二、订单；第三、首页`.
 *
 * @param {string} text - one non-blank line.
 * @returns {string[]} the pieces when the line packs two or more items,
 *   otherwise the original text as a single part.
 */
export function splitInlineLine(text) {
  const source = String(text)

  /* Circled digits: a split point only at the start or after whitespace. */
  const circledPositions = []
  for (let i = 0; i < source.length; i++) {
    if (!CIRCLED.test(source[i])) continue
    if (i === 0 || /\s/.test(source[i - 1])) circledPositions.push(i)
  }

  /* 第N markers: a split point only where the marker is its own clause — at
   * the start, or after a separator. */
  const ordinalPositions = []
  INLINE_ORDINAL.lastIndex = 0
  let found
  while ((found = INLINE_ORDINAL.exec(source)) !== null) {
    const at = found.index
    if (at === 0 || /[\s；;。！？!?，,、]/.test(source[at - 1])) ordinalPositions.push(at)
  }

  const positions = [...new Set([...circledPositions, ...ordinalPositions])].sort((a, b) => a - b)
  if (positions.length < 2) return [text]

  const pieces = []
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i]
    const end = i + 1 < positions.length ? positions[i + 1] : source.length
    const piece = source.slice(start, end).trim()
    if (piece.length > 0) pieces.push(piece)
  }

  /* Text before the first split point is prose and keeps its own entry. */
  const lead = source.slice(0, positions[0]).trim()

  /* "第一、第二、第三" names items without saying anything about them, so it
   * is one sentence, not three requirements. */
  if (pieces.some((piece) => inlinePayload(piece).length === 0)) return [text]

  return lead.length > 0 ? [lead, ...pieces] : pieces
}

/**
 * Split one requirements text into entries.
 *
 * The strategy, in order:
 *   1. Numbered / bulleted lines: every marker starts an entry, and the lines
 *      that follow (until the next marker) belong to it.
 *   2. No markers at all: blank-line separated paragraphs become entries.
 *   3. A text that is one paragraph with no markers stays one entry.
 *
 * @param {string} text - the raw requirements text.
 * @returns {string[]} one string per requirement, empty ones removed.
 */
export function splitRequirements(text) {
  const normalised = String(text == null ? '' : text).replace(/\r\n?/g, '\n')
  if (normalised.trim().length === 0) return []

  const lines = normalised.split('\n')
  const markerCount = lines.filter((line) => isMarker(line)).length

  /* No list structure: fall back to blank-line paragraphs. */
  if (markerCount === 0) {
    const paragraphs = normalised
      .split(/\n\s*\n+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    return paragraphs.length > 0 ? paragraphs : [normalised.trim()]
  }

  const entries = []
  let current = null
  const preamble = []

  /* The item level is the shallowest marker indent, but a text whose every
   * marker is indented is a list nested under a prose line, not a list of
   * requirements at column zero. */
  let baseIndent = null
  for (const raw of lines) {
    const probe = raw.replace(/\s+$/, '')
    if (probe.trim().length === 0) continue
    for (const piece of splitInlineLine(probe)) {
      if (markerPayload(piece) === null) continue
      const indent = indentOf(piece)
      if (baseIndent === null || indent < baseIndent) baseIndent = indent
    }
  }
  if (baseIndent === null || baseIndent > 0) baseIndent = 0

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    if (line.trim().length === 0) {
      if (current !== null) current.parts.push('')
      continue
    }

    /* A line packing several circled digits is several markers in a row. */
    const pieces = splitInlineLine(line)
    if (pieces.length > 1) {
      for (const piece of pieces) {
        const piecePayload = markerPayload(piece)
        const pieceIndent = indentOf(piece)
        if (piecePayload !== null && pieceIndent <= baseIndent) {
          if (current !== null) entries.push(current)
          current = { head: piecePayload, parts: [] }
        } else if (current !== null) {
          current.parts.push(piece.trim())
        } else {
          preamble.push(piece.trim())
        }
      }
      continue
    }

    const indent = indentOf(raw)
    const payload = markerPayload(line)

    if (payload !== null && indent <= baseIndent) {
      if (current !== null) entries.push(current)
      current = { head: payload, parts: [] }
      continue
    }
    /* A deeper marker is a child: keep its own marker text in the body. */
    if (current === null) {
      preamble.push(line.trim())
    } else {
      current.parts.push(line.trim())
    }
  }
  if (current !== null) entries.push(current)

  const result = []
  const lead = preamble.join('\n').trim()
  if (lead.length > 0) {
    const leadsIntoNestedItems = entries.length > 0 && baseIndent > 0
    const leadLines = lead.split('\n').filter((part) => part.length > 0)
    if (leadsIntoNestedItems && leadLines.length === 1) {
      const first = entries[0]
      entries[0] = {
        head: leadLines[0],
        parts: [`${first.head}\n${first.parts.join('\n')}`.trim()],
      }
    } else {
      result.push(lead)
    }
  }
  for (const entry of entries) {
    const body = entry.parts.join('\n').trim()
    const full = body.length > 0 ? `${entry.head}\n${body}` : entry.head
    const trimmed = full.trim()
    if (trimmed.length > 0) result.push(trimmed)
  }
  return result
}

/**
 * Pull the prose that introduces the list out of the entries, so it can be
 * shown as the batch's background instead of a requirement of its own.
 *
 * The lead is the first entry only when it is prose: it carries no list marker
 * and the entries after it are marked items.
 *
 * @param {string[]} entries - the split entries.
 * @returns {{ background: string, items: string[] }} the background and the items.
 */
export function splitBackground(entries) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length === 0) return { background: '', items: [] }
  const first = list[0]
  if (list.length === 1 || markerPayload(first.split('\n')[0]) !== null) {
    return { background: '', items: list }
  }
  return { background: first, items: list.slice(1) }
}
