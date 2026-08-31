import { UnexpectedResponseError } from './errors.js'

export interface LoginFormFields {
  viewState: string
  viewStateGenerator: string
  eventValidation: string
  previousPage: string
}

const INPUT_TAG = /<input\b[^>]*>/gi
const ATTRIBUTE = /([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g

function hiddenInputs(html: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const tag of html.match(INPUT_TAG) ?? []) {
    const attrs: Record<string, string> = {}
    for (const m of tag.matchAll(ATTRIBUTE)) {
      attrs[m[1].toLowerCase()] = m[3] ?? m[4] ?? ''
    }
    const key = attrs.id ?? attrs.name
    if (key) {
      result.set(key, attrs.value ?? '')
    }
  }
  return result
}

export function parseLoginForm(html: string): LoginFormFields {
  const inputs = hiddenInputs(html)
  const viewState = inputs.get('__VIEWSTATE')
  if (viewState === undefined) {
    throw new UnexpectedResponseError('Alarm.com login page did not contain the expected form (no __VIEWSTATE)')
  }
  return {
    viewState,
    viewStateGenerator: inputs.get('__VIEWSTATEGENERATOR') ?? '',
    eventValidation: inputs.get('__EVENTVALIDATION') ?? '',
    previousPage: inputs.get('__PREVIOUSPAGE') ?? '',
  }
}
