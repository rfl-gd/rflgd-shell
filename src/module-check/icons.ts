/**
 * Lucide icon names a module manifest may name as its `icon`: the ones the
 * platform maps to services, plus the `Box` fallback. The module check warns
 * about any other name, and `ServiceIcon` bundles exactly these. rflgd-base
 * builds its icon map from this list.
 */
export const MODULE_ICON_NAMES = [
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
] as const

export type ModuleIconName = (typeof MODULE_ICON_NAMES)[number]
