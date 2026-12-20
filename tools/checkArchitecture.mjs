import ts from 'typescript'
import { relative, resolve, sep } from 'node:path'

const forbidden = {
    physics: ['ui', 'app', 'rendering', 'audio', 'ffb', 'engineering'],
    vehicle: ['simulation', 'ui', 'rendering', 'app', 'engineering'],
    world: ['ui', 'app', 'engineering'],
    audio: ['ui', 'app', 'engineering'],
    input: ['ui', 'rendering', 'app', 'scenarios', 'engineering']
}

const root = resolve('src')
const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile)
const { fileNames, options } = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd())
const program = ts.createProgram(fileNames, options)
const graph = new Map()
const violations = new Set()

function pathOf(file) {
    return relative(root, file).split(sep).join('/')
}

function dependency(source, specifier, typeOnly, dynamic = false) {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return
    const name = specifier.text.split('?')[0]
    const target = ts.resolveModuleName(name, source.fileName, options, ts.sys).resolvedModule
    if (!target || target.isExternalLibraryImport) return

    const from = pathOf(source.fileName)
    const to = pathOf(target.resolvedFileName)
    const owner = from.split('/')[0]
    const layer = to.split('/')[0]
    const concreteWorld = ['physics', 'audio'].includes(owner) && /^world\/(parking|tracks)\//.test(to)
    if (to === 'main.ts' || forbidden[owner]?.includes(layer) || concreteWorld) {
        violations.add('Запрещённая зависимость ' + from + ' → ' + to)
    }
    if (!typeOnly && !dynamic) graph.get(from).add(to)
}

function inspect(source, node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const clause = ts.isImportDeclaration(node) ? node.importClause : node
        const bindings = ts.isImportDeclaration(node) ? clause?.namedBindings : node.exportClause
        const onlyTypes = clause?.isTypeOnly || (!node.importClause?.name && bindings?.elements?.length &&
            bindings.elements.every(item => item.isTypeOnly))
        dependency(source, node.moduleSpecifier, onlyTypes)
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        dependency(source, node.argument.literal, true)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        dependency(source, node.arguments[0], false, true)
    }
    ts.forEachChild(node, child => inspect(source, child))
}

for (const source of program.getSourceFiles()) {
    if (source.isDeclarationFile || pathOf(source.fileName).startsWith('../')) continue
    graph.set(pathOf(source.fileName), new Set())
    inspect(source, source)
}

const visited = new Set()
const stack = []
function visit(file) {
    const start = stack.indexOf(file)
    if (start >= 0) violations.add('Цикл импортов ' + [...stack.slice(start), file].join(' → '))
    if (visited.has(file)) return
    visited.add(file)
    stack.push(file)
    for (const target of graph.get(file) ?? []) visit(target)
    stack.pop()
}

for (const file of graph.keys()) visit(file)
for (const message of violations) console.error(message)
if (violations.size) process.exitCode = 1
else console.log('Проверены границы подсистем и статические импорты ' + graph.size + ' модулей')
