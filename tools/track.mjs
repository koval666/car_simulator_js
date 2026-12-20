const layout = process.argv[2] ?? 'full'
const layouts = ['full', 'short', 'kazan', 'kazan-winter', 'moscow', 'moscow-race', 'moscow-sprint',
    'togliatti', 'togliatti-chicane', 'sochi', 'sochi-short']
if (process.argv.length > 3 || !layouts.includes(layout)) {
    throw new Error('Укажите конфигурацию из списка ' + layouts.join(', '))
}
if (layout.startsWith('kazan')) await import('./kazan.mjs')
else if (layout.startsWith('moscow')) await import('./moscow.mjs')
else if (layout.startsWith('togliatti')) await import('./togliatti.mjs')
else if (layout.startsWith('sochi')) await import('./sochi.mjs')
else await import('./tsukuba.mjs')
