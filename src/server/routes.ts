import type { IncomingMessage, ServerResponse } from 'node:http';
import { baseName, formatFileId, integer, normalizePath, parseFileId, ttlSeconds } from '../protocol.js';
import { HttpError } from './errors.js';
import { sendFile } from './read.js';
import { version, type Store } from './store.js';
import { checkPlacement, mode, tags, upload, type UploadLimits } from './upload.js';

export interface Services {
  master: string;
  volume: string;
  filer: string;
}

interface Context {
  request: IncomingMessage;
  response: ServerResponse;
  store: Store;
  limits: UploadLimits;
  urls: Services;
  path: string;
  trailing: boolean;
  query: URLSearchParams;
}

function json(response: ServerResponse, data: unknown, status = 200): void {
  const body = Buffer.from(JSON.stringify(data));
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length });
  response.end(body);
}

function only(request: IncomingMessage, ...allowed: string[]): void {
  if (!allowed.includes(request.method!)) {
    throw new HttpError(405, 'Expected ' + allowed.join(' or '));
  }
}

function lookup(ctx: Context, location: { url: string; publicUrl: string }): void {
  const { store, response, query } = ctx;
  const id = query.get('fileId') || query.get('volumeId') || '';
  const volumeId = id.includes(',')
    ? parseFileId(id).volumeId
    : integer(Number(id), 'volumeId', 1, 0xffffffff);
  const volume = store.volumes.lookup(volumeId);
  if (query.get('collection') && query.get('collection') !== volume.collection) {
    throw new HttpError(404, 'Volume not found in collection');
  }
  json(response, { volumeOrFileId: String(volumeId), locations: [location] });
}

async function master(ctx: Context): Promise<void> {
  const { request, response, path, store, urls, query } = ctx;
  const url = new URL(urls.volume).host;
  if (path === '/submit') {
    only(request, 'POST');
    checkPlacement(query);
    const fid = store.volumes.assign(query.get('collection') ?? '', ttlSeconds(query.get('ttl') ?? ''), 1);
    const { body } = await upload(request, store, fid, query, ctx.limits);
    json(
      response,
      { fid, fileName: body.name, fileUrl: url + '/' + fid, size: body.size, eTag: body.eTag },
      201,
    );
    return;
  }
  only(request, 'GET', 'HEAD');
  const location = { url, publicUrl: url };
  switch (path) {
    case '/cluster/healthz':
      response.writeHead(200).end();
      return;
    case '/cluster/status':
      json(response, { IsLeader: true, Leader: new URL(urls.master).host, Peers: [] });
      return;
    case '/dir/assign': {
      only(request, 'GET');
      checkPlacement(query);
      const count = integer(Number(query.get('count') ?? 1), 'count', 1, 0xffffffff);
      const fid = store.volumes.assign(
        query.get('collection') ?? '',
        ttlSeconds(query.get('ttl') ?? ''),
        count,
      );
      json(response, { fid, count, ...location });
      return;
    }
    case '/dir/lookup':
      lookup(ctx, location);
      return;
    case '/dir/status': {
      const volumes = store.volumes.status();
      const node = {
        Url: url,
        PublicUrl: url,
        Volumes: volumes.length,
        VolumeIds: volumes.map((v) => v.Id).join(','),
      };
      const layouts = volumes.map((v) => ({
        replication: '000',
        collection: v.Collection,
        writables: [v.Id],
      }));
      json(response, {
        Version: version,
        Topology: {
          DataCenters: [{ Id: 'DefaultDataCenter', Racks: [{ Id: 'DefaultRack', DataNodes: [node] }] }],
          Layouts: layouts,
        },
      });
      return;
    }
    default:
      throw new HttpError(404, 'Unknown master path');
  }
}

async function save(ctx: Context, path: string): Promise<void> {
  const { response, request, store, query, limits } = ctx;
  const { body, md5, etag, unchanged } = await upload(request, store, path, query, limits);
  response.setHeader('Content-MD5', md5);
  if (etag) {
    response.setHeader('ETag', etag);
  }
  if (unchanged) {
    response.writeHead(204).end();
  } else {
    json(response, body, 201);
  }
}

async function volume(ctx: Context): Promise<void> {
  const { path, request, response, store } = ctx;
  if (path === '/healthz' || path === '/status') {
    only(request, 'GET', 'HEAD');
    if (path === '/healthz') {
      response.writeHead(200).end();
    } else {
      json(response, { Version: version, Volumes: store.volumes.status() });
    }
    return;
  }
  const token = path.slice(1).split('/')[0]!.split('.')[0]!;
  const fid = formatFileId(parseFileId(token));
  switch (request.method) {
    case 'GET':
    case 'HEAD': {
      const file = store.openVolume(fid);
      await sendFile(request, response, store.db, file, file.info.filename ?? fid);
      return;
    }
    case 'PUT':
    case 'POST':
      await save(ctx, fid);
      return;
    case 'DELETE': {
      store.volumes.reservation(fid);
      const { info } = store.openVolume(fid);
      store.delete(fid);
      json(response, { size: info.size }, 202);
      return;
    }
    default:
      throw new HttpError(405, 'Unsupported volume operation');
  }
}

async function readFiler(ctx: Context): Promise<void> {
  const { store, response, request, path, query, trailing } = ctx;
  if (query.get('metadata') === 'true') {
    json(response, store.metadata(path));
    return;
  }
  const file = store.open(path, request.method !== 'HEAD');
  if (file.info.mode >= 0x80000000) {
    if (request.method === 'HEAD') {
      response.writeHead(200).end();
    } else {
      json(response, store.list(path, query));
    }
    return;
  }
  if (trailing) {
    throw new HttpError(404, 'Expected a directory');
  }
  await sendFile(request, response, store.db, file, baseName(path));
}

function transfer(ctx: Context): void {
  const { request, response, query, store, path, trailing } = ctx;
  only(request, 'POST');
  const copy = query.has('cp.from');
  if (copy && query.has('mv.from')) {
    throw new HttpError(400, 'Choose one transfer operation');
  }
  const from = normalizePath(query.get(copy ? 'cp.from' : 'mv.from')!);
  const target = trailing ? normalizePath(path + '/' + baseName(from)) : path;
  store.transfer(from, target, copy);
  if (copy) {
    response.setHeader('X-SeaweedFS-Copy-Committed', 'true');
  }
  response.writeHead(204).end();
}

async function filer(ctx: Context): Promise<void> {
  const { request, response, query, path, store, trailing } = ctx;
  if (request.method === 'GET' || request.method === 'HEAD') {
    return readFiler(ctx);
  }
  if (query.has('tagging')) {
    only(request, 'PUT', 'DELETE');
    const names = query.get('tagging')!;
    const changes = request.method === 'PUT' ? tags(request) : names.split(',').filter(Boolean);
    store.tag(path, changes);
    response.writeHead(202).end();
    return;
  }
  if (query.has('mv.from') || query.has('cp.from')) {
    transfer(ctx);
    return;
  }
  if (request.method === 'DELETE') {
    store.delete(path, query.get('recursive') === 'true');
    response.writeHead(204).end();
    return;
  }
  only(request, 'POST', 'PUT');
  if (
    trailing &&
    request.method === 'POST' &&
    !request.headers['transfer-encoding'] &&
    !Number(request.headers['content-length'])
  ) {
    store.mkdir(path, mode(query));
    json(response, { name: baseName(path) }, 201);
    return;
  }
  await save(ctx, trailing && path !== '/' ? path + '/' : path);
}

const routes = { master, volume, filer };

export async function handle(
  service: keyof Services,
  request: IncomingMessage,
  response: ServerResponse,
  store: Store,
  limits: UploadLimits,
  urls: Services,
): Promise<void> {
  try {
    const raw = request.url!;
    const split = raw.indexOf('?');
    const pathname = decodeURIComponent(split < 0 ? raw : raw.slice(0, split));
    if (!pathname.startsWith('/')) {
      throw new HttpError(400, 'Expected an absolute path');
    }
    const path = normalizePath(pathname);
    const query = new URLSearchParams(split < 0 ? '' : raw.slice(split + 1));
    const trailing = pathname.endsWith('/');
    store.expire();
    await routes[service]({ request, response, store, limits, urls, path, query, trailing });
  } catch (error) {
    if (response.headersSent || response.destroyed) {
      response.destroy();
      return;
    }
    const invalid = error instanceof URIError || error instanceof TypeError || error instanceof RangeError;
    let status = invalid ? 400 : 500;
    if (error instanceof HttpError) {
      status = error.status;
    }
    const message = error instanceof Error && status !== 500 ? error.message : 'Storage operation failed';
    json(response, { error: message }, status);
  } finally {
    if (!request.complete) {
      request.resume();
    }
  }
}
