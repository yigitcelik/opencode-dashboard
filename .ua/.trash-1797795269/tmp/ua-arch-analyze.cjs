#!/usr/bin/env node
// Structural analysis for architecture layer identification.
// Usage: node ua-arch-analyze.js <input.json> <output.json>
'use strict';
const fs = require('fs');

const [, , inputPath, outputPath] = process.argv;
if (!inputPath || !outputPath) {
  console.error('usage: ua-arch-analyze.js <input.json> <output.json>');
  process.exit(1);
}

const { fileNodes, importEdges, allEdges } = JSON.parse(fs.readFileSync(inputPath, 'utf8'));

// ---------- A. Directory Grouping ----------
function commonPrefix(paths) {
  if (paths.length === 0) return '';
  const parts = paths.map(p => p.split('/'));
  let prefix = [];
  const first = parts[0];
  for (let i = 0; i < first.length - 1; i++) {
    if (parts.every(p => p.length > i + 1 && p[i] === first[i])) prefix.push(first[i]);
    else break;
  }
  return prefix.length ? prefix.join('/') + '/' : '';
}
const prefix = commonPrefix(fileNodes.map(n => n.filePath));
function dirGroup(node) {
  const rel = node.filePath.startsWith(prefix) ? node.filePath.slice(prefix.length) : node.filePath;
  const segs = rel.split('/');
  return segs.length > 1 ? segs[0] : '(root)';
}
const nodeById = new Map(fileNodes.map(n => [n.id, n]));
const groupOf = new Map(fileNodes.map(n => [n.id, dirGroup(n)]));
const directoryGroups = {};
for (const n of fileNodes) {
  const g = groupOf.get(n.id);
  (directoryGroups[g] = directoryGroups[g] || []).push(n.id);
}

// ---------- B. Node Type Grouping ----------
const nodeTypeGroups = {};
for (const n of fileNodes) (nodeTypeGroups[n.type] = nodeTypeGroups[n.type] || []).push(n.id);

// ---------- C. Import Adjacency ----------
const fanIn = {}, fanOut = {};
for (const n of fileNodes) { fanIn[n.id] = 0; fanOut[n.id] = 0; }
for (const e of importEdges) {
  if (fanOut[e.source] !== undefined) fanOut[e.source]++;
  if (fanIn[e.target] !== undefined) fanIn[e.target]++;
}
const groupImports = {}; // group -> {importsFrom:Set, importedBy:Set}
for (const g of Object.keys(directoryGroups)) groupImports[g] = { importsFrom: new Set(), importedBy: new Set() };
for (const e of importEdges) {
  const gs = groupOf.get(e.source), gt = groupOf.get(e.target);
  if (gs && gt && gs !== gt) {
    groupImports[gs].importsFrom.add(gt);
    groupImports[gt].importedBy.add(gs);
  }
}
const groupImportSummary = Object.fromEntries(Object.entries(groupImports).map(([g, v]) =>
  [g, { importsFrom: [...v.importsFrom], importedBy: [...v.importedBy] }]));

// ---------- D. Cross-Category Dependency Analysis ----------
const typeOf = id => {
  if (nodeById.has(id)) return nodeById.get(id).type;
  const m = /^(file|config|document|service|pipeline|table|schema|resource|endpoint):/.exec(id);
  return m ? m[1] : id.split(':')[0];
};
const crossCounts = new Map();
for (const e of allEdges) {
  const key = `${typeOf(e.source)}|${typeOf(e.target)}|${e.type}`;
  crossCounts.set(key, (crossCounts.get(key) || 0) + 1);
}
const crossCategoryEdges = [...crossCounts.entries()].map(([k, count]) => {
  const [fromType, toType, edgeType] = k.split('|');
  return { fromType, toType, edgeType, count };
});

// ---------- E. Inter-Group Import Frequency ----------
const interCounts = new Map();
for (const e of importEdges) {
  const gs = groupOf.get(e.source), gt = groupOf.get(e.target);
  if (!gs || !gt) continue;
  const key = `${gs}|${gt}`;
  interCounts.set(key, (interCounts.get(key) || 0) + 1);
}
const interGroupImports = [...interCounts.entries()]
  .filter(([k]) => { const [a, b] = k.split('|'); return a !== b; })
  .map(([k, count]) => { const [from, to] = k.split('|'); return { from, to, count }; });

// ---------- F. Intra-Group Density ----------
// Use all file-level edges for density (imports + depends_on etc.)
const intraGroupDensity = {};
for (const g of Object.keys(directoryGroups)) intraGroupDensity[g] = { internalEdges: 0, totalEdges: 0, density: 0 };
for (const e of allEdges) {
  const gs = groupOf.get(e.source), gt = groupOf.get(e.target);
  if (gs) intraGroupDensity[gs].totalEdges++;
  if (gt && gt !== gs) intraGroupDensity[gt].totalEdges++;
  if (gs && gt && gs === gt) intraGroupDensity[gs].internalEdges++;
}
for (const g of Object.keys(intraGroupDensity)) {
  const d = intraGroupDensity[g];
  d.density = d.totalEdges ? +(d.internalEdges / d.totalEdges).toFixed(2) : 0;
}

// ---------- G. Directory Pattern Matching ----------
const PATTERNS = {
  routes: 'api', api: 'api', controllers: 'api', endpoints: 'api', handlers: 'api', serializers: 'api', controller: 'api', routers: 'api', blueprints: 'api',
  services: 'service', core: 'service', lib: 'service', domain: 'service', logic: 'service', internal: 'service', composables: 'service', signals: 'service', mailers: 'service', jobs: 'service', channels: 'service',
  models: 'data', db: 'data', data: 'data', persistence: 'data', repository: 'data', entities: 'data', migrations: 'data', entity: 'entity', sql: 'data', database: 'data', schema: 'data',
  components: 'ui', views: 'ui', pages: 'ui', ui: 'ui', layouts: 'ui', screens: 'ui',
  middleware: 'middleware', plugins: 'middleware', interceptors: 'middleware', guards: 'middleware',
  utils: 'utility', helpers: 'utility', common: 'utility', shared: 'utility', tools: 'utility', templatetags: 'utility', pkg: 'utility',
  config: 'config', constants: 'config', env: 'config', settings: 'config', management: 'config', commands: 'config',
  __tests__: 'test', test: 'test', tests: 'test', spec: 'test', specs: 'test',
  types: 'types', interfaces: 'types', schemas: 'types', contracts: 'types', dtos: 'types', dto: 'types', request: 'types', response: 'types',
  hooks: 'hooks', store: 'state', state: 'state', reducers: 'state', actions: 'state', slices: 'state',
  assets: 'assets', static: 'assets', public: 'assets',
  cmd: 'entry', bin: 'entry',
  docs: 'documentation', documentation: 'documentation', wiki: 'documentation',
  deploy: 'infrastructure', deployment: 'infrastructure', infra: 'infrastructure', infrastructure: 'infrastructure', k8s: 'infrastructure', kubernetes: 'infrastructure', helm: 'infrastructure', charts: 'infrastructure', terraform: 'infrastructure', tf: 'infrastructure', docker: 'infrastructure',
  '.github': 'ci-cd', '.gitlab': 'ci-cd', '.circleci': 'ci-cd',
};
const patternMatches = {};
for (const g of Object.keys(directoryGroups)) {
  patternMatches[g] = PATTERNS[g] || null;
}
// File-level pattern hints
const filePatternHints = {};
for (const n of fileNodes) {
  const p = n.filePath;
  let hint = null;
  if (/(\.test\.|\.spec\.)|(\/|^)test_[^/]+\.py|(\/|^)_test\.go|Test\.java|_spec\.rb|Test\.php|Tests\.cs/.test(p)) hint = 'test';
  else if (/\.d\.ts$/.test(p)) hint = 'types';
  else if (/\/\.github\/workflows\/|^\.github\/workflows\//.test(p)) hint = 'ci-cd';
  else if (/Dockerfile|docker-compose\./.test(p)) hint = 'infrastructure';
  else if (/\.(md|rst)$/.test(p)) hint = 'documentation';
  else if (/\.sql$/.test(p)) hint = 'data';
  else if (/\.graphql$|\.gql$|\.proto$/.test(p)) hint = 'types';
  else if (/Makefile$/.test(p)) hint = 'infrastructure';
  else if (/(^|\/)(index|app)\.(ts|js|tsx|jsx)$/.test(p) || /__init__\.py$/.test(p)) hint = 'entry';
  else if (/(^|\/)(package\.json|tsconfig\.json|Cargo\.toml|go\.mod|Gemfile|pom\.xml|build\.gradle|composer\.json)$/.test(p)) hint = 'config';
  else if (/\.sh$/.test(p)) hint = 'script';
  else if (/\.css$/.test(p)) hint = 'styling';
  else if (/\.html?$/.test(p)) hint = 'markup';
  if (hint) filePatternHints[n.id] = hint;
}

// ---------- H. Deployment Topology ----------
const paths = fileNodes.map(n => n.filePath);
const deploymentTopology = {
  hasDockerfile: paths.some(p => /Dockerfile/.test(p)),
  hasCompose: paths.some(p => /docker-compose\./.test(p)),
  hasK8s: paths.some(p => /(k8s|kubernetes|helm)\//.test(p)),
  hasTerraform: paths.some(p => /\.tf(vars)?$/.test(p)),
  hasCI: paths.some(p => /^\.github\/workflows\//.test(p) || /\.gitlab-ci\.yml$/.test(p) || /Jenkinsfile$/.test(p)),
  infraFiles: paths.filter(p => /Dockerfile|docker-compose\.|\.tf$|^\.github\/workflows\/|\.gitlab-ci\.yml$|Jenkinsfile$|\.sh$/.test(p)),
};

// ---------- I. Data Pipeline Detection ----------
const dataPipeline = {
  schemaFiles: paths.filter(p => /\.sql$|\.graphql$|\.proto$|\.prisma$/.test(p)),
  migrationFiles: paths.filter(p => /migrations\//.test(p)),
  dataModelFiles: fileNodes.filter(n => (n.tags || []).includes('data-model') || /models?\//.test(n.filePath)).map(n => n.id),
  apiHandlerFiles: fileNodes.filter(n => (n.tags || []).includes('api-handler') || /routes?\//.test(n.filePath)).map(n => n.id),
};

// ---------- J. Documentation Coverage ----------
const docFiles = fileNodes.filter(n => /\.(md|rst)$/.test(n.filePath));
const groupsWithDocsSet = new Set();
for (const d of docFiles) {
  groupsWithDocsSet.add(groupOf.get(d.id));
  // docs referencing a group path in their summary count as coverage
  const txt = (d.summary || '') + ' ' + (d.name || '');
  for (const g of Object.keys(directoryGroups)) if (g !== '(root)' && txt.includes(g)) groupsWithDocsSet.add(g);
}
const totalGroups = Object.keys(directoryGroups).length;
const groupsWithDocs = [...groupsWithDocsSet];
const docCoverage = {
  groupsWithDocs: groupsWithDocs.length,
  totalGroups,
  coverageRatio: totalGroups ? +(groupsWithDocs.length / totalGroups).toFixed(2) : 0,
  undocumentedGroups: Object.keys(directoryGroups).filter(g => !groupsWithDocsSet.has(g)),
};

// ---------- K. Dependency Direction ----------
const dirMap = {};
for (const { from, to, count } of interGroupImports) {
  const key = [from, to].sort().join('|');
  dirMap[key] = dirMap[key] || {};
  dirMap[key][`${from}->${to}`] = count;
}
const dependencyDirection = [];
for (const [key, dirs] of Object.entries(dirMap)) {
  const [a, b] = key.split('|');
  const ab = dirs[`${a}->${b}`] || 0, ba = dirs[`${b}->${a}`] || 0;
  if (ab > ba) dependencyDirection.push({ dependent: a, dependsOn: b });
  else if (ba > ab) dependencyDirection.push({ dependent: b, dependsOn: a });
  else dependencyDirection.push({ dependent: a, dependsOn: b, bidirectional: true });
}

// ---------- Stats ----------
const filesPerGroup = Object.fromEntries(Object.entries(directoryGroups).map(([g, ids]) => [g, ids.length]));
const nodeTypeCounts = Object.fromEntries(Object.entries(nodeTypeGroups).map(([t, ids]) => [t, ids.length]));

const results = {
  scriptCompleted: true,
  commonPrefix: prefix,
  directoryGroups,
  nodeTypeGroups,
  crossCategoryEdges,
  interGroupImports,
  intraGroupDensity,
  patternMatches,
  filePatternHints,
  deploymentTopology,
  dataPipeline,
  docCoverage,
  dependencyDirection,
  groupImportSummary,
  fileStats: { totalFileNodes: fileNodes.length, filesPerGroup, nodeTypeCounts },
  fileFanIn: fanIn,
  fileFanOut: fanOut,
};

fs.writeFileSync(outputPath, JSON.stringify(results, null, 2));
process.exit(0);
