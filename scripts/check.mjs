import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function findJavaScriptFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      return findJavaScriptFiles(fullPath);
    }
    return ['.js', '.mjs'].includes(extname(entry.name)) ? [fullPath] : [];
  });
}

const files = [
  'service-worker.js',
  ...findJavaScriptFiles('src'),
  ...findJavaScriptFiles('scripts'),
  ...findJavaScriptFiles('test'),
];

for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

for (const file of files.filter((candidate) => ['.js', '.mjs'].includes(extname(candidate)))) {
  const source = readFileSync(file, 'utf8');
  const importPattern = /(?:from\s+|import\s*)['"](\.[^'"]+)['"]/g;
  for (const match of source.matchAll(importPattern)) {
    const importedPath = resolve(dirname(file), match[1].split('?')[0]);
    if (!existsSync(importedPath)) {
      throw new Error(`${file} imports missing file ${match[1]}`);
    }
  }
}

const serviceWorkerSource = readFileSync('service-worker.js', 'utf8');
const shellPaths = [...serviceWorkerSource.matchAll(/^\s*'((?:\.\/)[^']+)',?$/gm)]
  .map((match) => match[1])
  .filter((path) => path !== './');
for (const shellPath of shellPaths) {
  if (!existsSync(shellPath.slice(2))) {
    throw new Error(`Service worker caches missing file ${shellPath}`);
  }
}

console.log(`Syntax check passed for ${files.length} JavaScript files.`);
