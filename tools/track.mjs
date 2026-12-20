const layout = process.argv[2] ?? 'full'
if (process.argv.length > 3 || !['full', 'short', 'kazan'].includes(layout)) {
    throw new Error('Укажите full, short или kazan')
}
if (layout === 'kazan') await import('./kazan.mjs')
else await import('./tsukuba.mjs')
