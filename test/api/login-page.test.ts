import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { UnexpectedResponseError } from '../../src/api/errors.js'
import { parseLoginForm } from '../../src/api/login-page.js'

const html = readFileSync(new URL('../fixtures/login.html', import.meta.url), 'utf8')

describe('parseLoginForm', () => {
  it('extracts the ASP.NET hidden fields by id', () => {
    expect(parseLoginForm(html)).toEqual({
      viewState: '/wEPDwUKMTIzNDU2Nzg5MGRk',
      viewStateGenerator: 'CA0B0334',
      eventValidation: '/wEdAAXvalidation',
      previousPage: 'prev-page-token',
    })
  })

  it('tolerates attribute order and a missing __PREVIOUSPAGE', () => {
    const reordered = '<input value="VS" id="__VIEWSTATE" type="hidden"><input id="__VIEWSTATEGENERATOR" value="G"><input id="__EVENTVALIDATION" value="EV">'
    expect(parseLoginForm(reordered)).toEqual({ viewState: 'VS', viewStateGenerator: 'G', eventValidation: 'EV', previousPage: '' })
  })

  it('throws UnexpectedResponseError when the page is not the login form', () => {
    expect(() => parseLoginForm('<html><body>Maintenance</body></html>')).toThrow(UnexpectedResponseError)
  })
})
