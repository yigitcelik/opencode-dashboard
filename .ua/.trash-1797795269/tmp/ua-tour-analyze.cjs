#!/usr/bin/env node
// Graph topology analysis for tour design.
// Usage: node ua-tour-analyze.js <input.json> <output.json>
'use strict';
const fs = require('fs');

const [, , inputPath, outputPath] = process.argv;
if (!inputPath || !outputPath) {
  console.error('usage: ua-tour-analyze.js <input.json> <output.json>');
  process.exit(1);
}

const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
const nodes = input.nodes || [];
const edges = input.edges || [];
const layers = input.layers || [];

const nodeById = new Map(nodes.map((n) => [n.id, n]));

// Collapse sub-file node IDs (function:/class:/etc.) to their parent file node
// so topology metrics apply to the file-level graph. e.g.
// "function:server.js:run" -> "file:server.js" if that node exists.
function collapse(id) {
  if (nodeById.has(id)) return id;
  const parts = id.split(':');
  if (parts.length >= 3) {
    const filePath = parts.slice(1, -1).join(':');
    for (const t of ['file', 'config', 'document', 'service', 'pipeline', 'table', 'schema', 'resource', 'endpoint']) {
      const cand = t + ':' + filePath;
      if (nodeById.has(cand)) return cand;
    }
  }
  return null;
}

// Edge list at file granularity, de-duplicated, no self-loops.
const fileEdges = [];
const seenPair = new Set();
for (const e of edges) {
  const s = collapse(e.source);
  const t = collapse(e.target);
  if (!s || !t || s === t) continue;
  const key = s + '||' + t + '||' + e.type;
  if (seenPair.has(key)) continue;
  seenPair.add(key);
  fileEdges.push({ source: s, target: t, type: e.type });
}

// A/B. Fan-in and fan-out
const fanIn = new Map();
const fanOut = new Map();
for (const n of nodes) { fanIn.set(n.id, 0); fanOut.set(n.id, 0); }
for (const e of fileEdges) {
  fanOut.set(e.source, (fanOut.get(e.source) || 0) + 1);
  fanIn.set(e.target, (fanIn.get(e.target) || 0) + 1);
}
const nameOf = (id) => (nodeById.get(id) ? nodeById.get(id).name : id);
const fanInRanking = [...fanIn.entries()]
  .map(([id, fanInCount]) => ({ id, fanIn: fanInCount, name: nameOf(id) }))
  .sort((a, b) => b.fanIn - a.fanIn).slice(0, 20);
const fanOutRanking = [...fanOut.entries()]
  .map(([id, fanOutCount]) => ({ id, fanOut: fanOutCount, name: nameOf(id) }))
  .sort((a, b) => b.fanOut - a.fanOut).slice(0, 20);

// C. Entry point candidates
const fanOutVals = [...fanOut.values()].sort((a, b) => a - b);
const fanInVals = [...fanIn.values()].sort((a, b) => a - b);
const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] : 0);
const fanOutTop10 = pct(fanOutVals, 0.9);
const fanInBottom25 = pct(fanInVals, 0.25);

const ENTRY_NAMES = new Set(['index.ts','index.js','main.ts','main.js','app.ts','app.js','server.ts','server.js','mod.rs','main.go','main.py','main.rs','manage.py','app.py','wsgi.py','asgi.py','run.py','__main__.py','Application.java','Main.java','Program.cs','config.ru','index.php','App.swift','Application.kt','main.cpp','main.c']);

const scores = [];
for (const n of nodes) {
  let score = 0;
  const fp = n.filePath || '';
  const base = fp.split('/').pop() || n.name;
  const depth = fp.split('/').length - 1;
  if (n.type === 'document') {
    if (base === 'README.md' && depth === 0) score += 5;
    else if (base.endsWith('.md') && depth === 0) score += 2;
  } else {
    if (ENTRY_NAMES.has(base)) score += 3;
    if (depth <= 1) score += 1;
    if (fanOut.get(n.id) >= fanOutTop10 && fanOutTop10 > 0) score += 1;
    if (fanIn.get(n.id) <= fanInBottom25) score += 1;
  }
  scores.push({ id: n.id, score, name: n.name, summary: n.summary });
}
const entryPointCandidates = scores.sort((a, b) => b.score - a.score).slice(0, 5);

// D. BFS from top code entry point (skip documents)
const start = entryPointCandidates.find((c) => nodeById.get(c.id) && nodeById.get(c.id).type !== 'document');
const adj = new Map();
for (const e of fileEdges) {
  if (e.type !== 'imports' && e.type !== 'calls') continue;
  if (!adj.has(e.source)) adj.set(e.source, []);
  adj.get(e.source).push(e.target);
}
const bfsTraversal = { startNode: start ? start.id : null, order: [], depthMap: {}, byDepth: {} };
if (start) {
  const queue = [start.id];
  bfsTraversal.depthMap[start.id] = 0;
  while (queue.length) {
    const cur = queue.shift();
    bfsTraversal.order.push(cur);
    const d = bfsTraversal.depthMap[cur];
    (bfsTraversal.byDepth[d] = bfsTraversal.byDepth[d] || []).push(cur);
    for (const nxt of adj.get(cur) || []) {
      if (!(nxt in bfsTraversal.depthMap)) {
        bfsTraversal.depthMap[nxt] = d + 1;
        queue.push(nxt);
      }
    }
  }
}

// E. Non-code inventory
const pick = (n) => ({ id: n.id, name: n.name, type: n.type, summary: n.summary });
const nonCodeFiles = { documentation: [], infrastructure: [], data: [], config: [] };
for (const n of nodes) {
  if (n.type === 'document') nonCodeFiles.documentation.push(pick(n));
  else if (['service', 'pipeline', 'resource'].includes(n.type)) nonCodeFiles.infrastructure.push(pick(n));
  else if (['table', 'schema', 'endpoint'].includes(n.type)) nonCodeFiles.data.push(pick(n));
  else if (n.type === 'config') nonCodeFiles.config.push(pick(n));
}

// F. Tightly coupled clusters (bidirectional pairs expanded by shared connections)
const pairHas = new Set(fileEdges.map((e) => e.source + '||' + e.target));
const undirected = new Map(); // key "a||b" sorted -> count of edges between
for (const e of fileEdges) {
  const key = [e.source, e.target].sort().join('||');
  undirected.set(key, (undirected.get(key) || 0) + 1);
}
const bidiPairs = [];
for (const e of fileEdges) {
  const rev = e.target + '||' + e.source;
  if (pairHas.has(rev) && e.source < e.target) bidiPairs.push([e.source, e.target]);
}
const clusters = [];
const inCluster = new Set();
for (const pair of bidiPairs) {
  if (pair.some((n) => inCluster.has(n))) continue;
  const cluster = new Set(pair);
  // expand: nodes connected to 2+ members
  for (const n of nodes) {
    if (cluster.has(n.id)) continue;
    let links = 0;
    for (const m of cluster) {
      const key = [n.id, m].sort().join('||');
      if (undirected.has(key)) links++;
    }
    if (links >= 2 && cluster.size < 5) cluster.add(n.id);
  }
  cluster.forEach((n) => inCluster.add(n));
  let edgeCount = 0;
  const arr = [...cluster];
  for (const e of fileEdges) {
    if (cluster.has(e.source) && cluster.has(e.target)) edgeCount++;
  }
  clusters.push({ nodes: arr, edgeCount });
}
clusters.sort((a, b) => b.edgeCount - a.edgeCount);

// If no bidirectional pairs, fall back to strongest undirected couplings
if (!clusters.length) {
  const ranked = [...undirected.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  for (const [key, count] of ranked) {
    clusters.push({ nodes: key.split('||'), edgeCount: count });
  }
}

// G. Layers
const layerOut = { count: layers.length, list: layers.map((l) => ({ id: l.id, name: l.name, description: l.description })) };

// H. Node summary index
const nodeSummaryIndex = {};
for (const n of nodes) nodeSummaryIndex[n.id] = { name: n.name, type: n.type, summary: n.summary };

const result = {
  scriptCompleted: true,
  entryPointCandidates,
  fanInRanking,
  fanOutRanking,
  bfsTraversal,
  nonCodeFiles,
  clusters: clusters.slice(0, 10),
  layers: layerOut,
  nodeSummaryIndex,
  totalNodes: nodes.length,
  totalEdges: edges.length,
};
fs.writeFileSync(outputPath, JSON.stringify(result, null, 2));
console.log('ok');
