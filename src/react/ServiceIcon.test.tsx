import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { ServiceIcon } from './ServiceIcon'

/**
 * The icon names rflgd-base may send (`MODULE_ICON_NAMES` in its
 * `src/lib/catalog/service-icons.ts`, as of 2026-12-16). When the platform adds
 * an icon, add it here and in ServiceIcon.tsx.
 */
const PLATFORM_ICON_NAMES = [
  'Activity',
  'AudioLines',
  'Bot',
  'BotMessageSquare',
  'Box',
  'Brain',
  'ClipboardList',
  'Contact',
  'Factory',
  'FileSearch',
  'FileSpreadsheet',
  'ListMusic',
  'MailPlus',
  'MessageSquareText',
  'PenTool',
  'PhoneCall',
  'ScanSearch',
  'ShieldCheck',
  'Sparkles',
  'Users',
  'WandSparkles',
  'Waypoints',
]

describe('ServiceIcon', () => {
  it.each(PLATFORM_ICON_NAMES)('renders the platform icon %s', (name) => {
    expect(renderToString(<ServiceIcon name={name} label="Xylophone" />)).toContain('<svg')
  })

  it('falls back to the initial for an unknown name', () => {
    expect(renderToString(<ServiceIcon name="Unknown" label="xylophone" />)).toBe('X')
  })
})
