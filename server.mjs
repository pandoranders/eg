import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const project = fileURLToPath(new URL('./', import.meta.url));

const types = new Map(Object.entries({
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}));

const images = fileURLToPath(new URL('./images/', import.meta.url));
await mkdir(images, { recursive: true });
const root = await realpath(images);

const page = (await readFile(new URL('./index.html', import.meta.url), 'utf8'))
  .replace('data-source="local"', 'data-source="server"');
const appAssets = new Map([
  ['/manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['/sw.js', 'text/javascript; charset=utf-8'],
  ['/app-icon.png', 'image/png'],
  ['/app-icon-192.png', 'image/png'],
  ['/app-icon-512.png', 'image/png'],
]);

async function gitAddedAt(name) {
  try {
    const { stdout } = await runFile('git',
      ['log', '--reverse', '--format=%cI', '--diff-filter=A', '--no-renames', '--', `images/${name}`],
      { cwd: project });
    return stdout.trim().split(/\r?\n/, 1)[0] || undefined;
  } catch {
    return undefined;
  }
}

async function scanAlbum(folders = [], staticPaths = false, addedDates = new Map()) {
  const album = { name: folders.at(-1) ?? basename(images), children: [], photos: [] };
  const directory = join(root, ...folders);
  const entries = await readdir(directory, { withFileTypes: true });
  if (folders.length === 1) {
    const priorDate = addedDates.get(album.name) ?? (staticPaths ? await gitAddedAt(album.name) : undefined);
    if (priorDate) {
      album.addedAt = priorDate;
    } else {
      const info = await lstat(directory);
      album.addedAt = (info.birthtimeMs > 0 ? info.birthtime : info.mtime).toISOString();
    }
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const parts = [...folders, entry.name];
    if (entry.isDirectory()) {
      let child;
      try {
        child = await scanAlbum(parts, staticPaths, addedDates);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
        throw error;
      }
      album.children.push(child);
    } else if (entry.isFile() && types.has(extname(entry.name).toLowerCase())) {
      const url = staticPaths
        ? `./images/${parts.map(encodeURIComponent).join('/')}`
        : `./photo?path=${encodeURIComponent(parts.join('/'))}`;
      album.photos.push({ name: entry.name, url });
    }
  }
  return album;
}

async function findPhoto(path) {
  const parts = path?.split('/');
  if (!parts || parts.some(part => !part || part.startsWith('.') || /[\\:\0]/.test(part))) return;
  const type = types.get(extname(parts.at(-1)).toLowerCase());
  if (!type) return;
  let candidate = root;
  for (const part of parts) {
    candidate = join(candidate, part);
    if ((await lstat(candidate)).isSymbolicLink()) return;
  }
  const resolved = await realpath(candidate);
  const fromRoot = relative(root, resolved);
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return;
  const info = await lstat(resolved);
  if (info.isFile()) return { resolved, type, size: info.size };
}

const server = createServer(async (request, response) => {
  const head = request.method === 'HEAD';
  function send(status, type, body) {
    response.writeHead(status, { 'Content-Type': type });
    response.end(head ? undefined : body);
  }

  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cache-Control', 'no-store');
  try {
    if (request.method !== 'GET' && !head) {
      response.setHeader('Allow', 'GET, HEAD');
      return send(405, 'text/plain', 'Method not allowed');
    }

    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/gallery.html') {
      return send(200, 'text/html; charset=utf-8', page);
    }
    const assetType = appAssets.get(url.pathname);
    if (assetType) {
      const asset = await readFile(new URL('.' + url.pathname, import.meta.url));
      return send(200, assetType, asset);
    }
    if (url.pathname === '/api/gallery') {
      return send(200, 'application/json; charset=utf-8', JSON.stringify(await scanAlbum()));
    }
    if (url.pathname === '/photo') {
      const photo = await findPhoto(url.searchParams.get('path'));
      if (photo) {
        response.writeHead(200, { 'Content-Type': photo.type, 'Content-Length': photo.size });
        if (head) response.end();
        else await pipeline(createReadStream(photo.resolved), response);
        return;
      }
    }
    send(404, 'text/plain', 'Not found');
  } catch (error) {
    if (response.headersSent || response.destroyed) {
      response.destroy();
    } else if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') {
      send(404, 'text/plain', 'Not found');
    } else {
      console.error(error);
      send(500, 'text/plain', 'Could not load the gallery');
    }
  }
});

if (process.argv.includes('--index')) {
  const manifestPath = new URL('./gallery.json', import.meta.url);
  const previous = await readFile(manifestPath, 'utf8').then(JSON.parse, error => {
    if (error.code === 'ENOENT') return { children: [] };
    throw error;
  });
  const addedDates = new Map(previous.children
    .filter(album => typeof album.addedAt === 'string' && Number.isFinite(Date.parse(album.addedAt)))
    .map(album => [album.name, album.addedAt]));
  const manifest = await scanAlbum([], true, addedDates);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log('Created gallery.json from the images folder.');
} else {
  server.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? '127.0.0.1', () => {
    const { port } = server.address();
    console.log(`e-gallery listening on port ${port}`);
  });
}
