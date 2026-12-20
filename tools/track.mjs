const layout = process.argv[2] ?? 'full'
if (process.argv.length > 3 || !['full', 'short', 'kazan', 'kazan-winter', 'moscow', 'moscow-race', 'moscow-sprint'].includes(layout)) {
    throw new Error('Укажите full, short, kazan, kazan-winter, moscow, moscow-race или moscow-sprint')
}
if (layout.startsWith('kazan')) await import('./kazan.mjs')
else if (layout.startsWith('moscow')) await import('./moscow.mjs')
else await import('./tsukuba.mjs')
