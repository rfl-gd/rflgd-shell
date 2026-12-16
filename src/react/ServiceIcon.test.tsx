import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { MODULE_ICON_NAMES } from '../module-check/icons'
import { ServiceIcon } from './ServiceIcon'

describe('ServiceIcon', () => {
  it.each(MODULE_ICON_NAMES)('renders the platform icon %s', (name) => {
    expect(renderToString(<ServiceIcon name={name} label="Xylophone" />)).toContain('<svg')
  })

  it('falls back to the initial for an unknown name', () => {
    expect(renderToString(<ServiceIcon name="Unknown" label="xylophone" />)).toBe('X')
  })
})
