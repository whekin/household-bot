/**
 * Text smileys, the way chats write them: closing brackets with nothing to close ("понял))"),
 * ":D", ":(", "xD". The prompt asks for almost none, but the model copies the habit from its
 * own older messages, so the last word is here.
 */

/** Links and code keep every character. */
const VERBATIM = /```[\s\S]*?```|`[^`]*`|\w+:\/\/[^\s()]*(?:\([^\s()]*\)[^\s()]*)*/gu
const MASK = '\uE000'

/** Faces made of letters and signs; a digit before the eyes means a time, a ratio or a code. */
const FACES = [
  /\s*(?<!\d)(?:[:;]|(?<!\S)=)-?[DPpР]+(?![\p{L}\p{N}=(])/gu,
  /\s*(?<![\p{L}\p{N}])[xXхХ][DДd]+(?![\p{L}\p{N}])/gu,
  /\s*(?<!\S)\^[_.-]?\^(?!\S)/gu
]
/** ":(" and "((" where a normal bracket would have text right after it, and ":/". */
const SAD = [/\s*(?:[:;=]-?\(+|\({2,}|(?<=\S)\($)(?=\s|[.,!?]|$)/gu, /\s*(?<!\S):-?[|/\\]+(?!\S)/gu]
const EYES = /\s*(?:[:;=]-?)?$/u

interface Smiley {
  start: number
  end: number
  sad: boolean
}

function smileys(source: string): Smiley[] {
  let text = source.replace(VERBATIM, (part) => MASK.repeat(part.length))
  const found: Smiley[] = []
  const take = (pattern: RegExp, sad: boolean) => {
    for (const match of text.matchAll(pattern)) {
      found.push({ start: match.index, end: match.index + match[0].length, sad })
    }
    text = text.replace(pattern, (part) => MASK.repeat(part.length))
  }
  for (const pattern of FACES) take(pattern, false)
  for (const pattern of SAD) take(pattern, true)

  let open = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '(') open += 1
    if (text[index] !== ')') continue
    const before = text.slice(0, index)
    // "(шучу :))": with another bracket still to come, this one belongs to the face.
    const isFaceInBrackets = /[:;=]-?$/.test(before) && text[index + 1] === ')'
    if (open > 0 && !isFaceInBrackets) {
      open -= 1
      continue
    }
    // "1)" and "а)" number a list.
    if (/(?:^|\s)(?:\d+|\p{L})$/u.test(before)) continue
    let end = index + 1
    while (open === 0 && text[end] === ')') end += 1
    found.push({ start: index - EYES.exec(before)![0].length, end, sad: false })
    index = end - 1
  }
  return found.toSorted((left, right) => left.start - right.start)
}

export function hasSmiley(text: string): boolean {
  return smileys(text).length > 0
}

/** Drops them all, or keeps the first one as a single ")", unless it was a sad one. */
export function limitSmileys(text: string, keepOne: boolean): string {
  let result = ''
  let from = 0
  for (const [order, { start, end, sad }] of smileys(text).entries()) {
    result += text.slice(from, start) + (keepOne && order === 0 && !sad ? ')' : '')
    from = end
  }
  return (result + text.slice(from)).trimEnd()
}
