const layout = process.argv[2] ?? 'full'
if (process.argv.length > 3 || !['full', 'short', 'kazan', 'kazan-winter', 'kazan-drift', 'kazan-drift-winter'].includes(layout)) {
    throw new Error('Укажите full, short, kazan, kazan-winter, kazan-drift или kazan-drift-winter')
}
if (layout.startsWith('kazan')) await import('./kazan.mjs')
else await import('./tsukuba.mjs')
