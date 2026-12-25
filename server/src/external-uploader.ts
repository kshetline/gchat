import axios, { AxiosInstance } from 'axios';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { randomBytes } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { extname } from 'node:path';
import { toInt } from '@tubular/util';
import express from 'express';
import { isShuttingDown, reportUploadProgress } from './app.js';
import { anonymizeProxy, closeAnonymizedProxy } from 'proxy-chain';

const UPLOAD_API_FILES_URL = process.env.UPLOAD_API_FILES_URL;
const UPLOAD_API_DELETE_URL = process.env.UPLOAD_API_DELETE_URL;
const UPLOAD_API_UPLOAD_URL = process.env.UPLOAD_API_UPLOAD_URL;
const UPLOAD_API_FOLDER = process.env.UPLOAD_API_FOLDER;
const UPLOAD_API_MAX_FILES = toInt(process.env.UPLOAD_API_MAX_FILES, 50);
const UPLOAD_API_MAX_TOTAL_SIZE = toInt(process.env.UPLOAD_API_MAX_TOTAL_SIZE_MB, 1000) * 1024 * 1024;
const UPLOAD_API_DEFAULT_EXPIRY = 259200;
const SOCKS5_HOST = process.env.SOCKS5_HOST;

type MFile = Express.Multer.File;

let inInit = false;
let localProxyUrl: string;
export let proxyIp: string;

// scheme should be socks5h for Node clients (remote DNS); proxy-chain accepts either.
function upstreamSocksUrl(scheme = 'socks5'): string {
  const user = encodeURIComponent(process.env.SOCKS5_USER ?? '');
  const pass = encodeURIComponent(process.env.SOCKS5_PASSWORD ?? '');
  const auth = user ? `${user}:${pass}@` : '';

  return SOCKS5_HOST ? `${scheme}://${auth}${SOCKS5_HOST}` : null;
}

// Chrome can't authenticate to a SOCKS5 proxy, so proxy-chain provides a local, no-auth
// HTTP proxy which forwards to the authenticated upstream SOCKS5 proxy.
export async function stopLocalProxy(): Promise<void> {
  if (localProxyUrl) {
    const url = localProxyUrl;

    localProxyUrl = undefined;
    await closeAnonymizedProxy(url, true);
  }
}

export async function initExternalUploader(force = false, newProxy = false): Promise<void> {
  if (inInit) return new Promise<void>(resolve => {
    const interval = setInterval(() => {
      if (!inInit || isShuttingDown()) {
        clearInterval(interval);
        resolve();
      }
    }, 100);
  });

  if (localProxyUrl && !force) return;

  inInit = true;

  let done = false;
  let error: string;

  for (let i = 0; i < 3; ++i) {
    try {
      if (newProxy)
        await stopLocalProxy();

      const proxyUrl = upstreamSocksUrl();

      localProxyUrl ??= proxyUrl && await anonymizeProxy(proxyUrl);
      console.info('External uploader initialized: ' + proxyIp);
      done = true;
      break;
    }
    catch (e) {
      newProxy = true;
      error = (e as any).message || e.toString();
    }
  }

  inInit = false;

  if (!done)
    throw new Error('Failed to initialize external uploader' + (error ? ': ' + error : ''));
}

let uploadApi: AxiosInstance;

function getUploadApi(): AxiosInstance {
  if (!uploadApi) {
    if (process.env.SOCKS5_HOST) {
      // socks5h: DNS is resolved by the proxy, not locally
      const agent = new SocksProxyAgent(upstreamSocksUrl('socks5h'), { keepAlive: true });

      uploadApi = axios.create({ httpAgent: agent, httpsAgent: agent, proxy: false });
    }
    else
      uploadApi = axios.create();
  }

  return uploadApi;
}

function uploadApiHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${process.env.UPLOAD_API_KEY}` };
}

interface ApiFile {
  isDir: boolean;
  createdAt: string;
  name: string;
  size: number;
  fileId: string;
}

async function getUploadApiFiles(signal?: AbortSignal): Promise<ApiFile[]> {
  const response = (await getUploadApi().get<{ files?: ApiFile[]; total: number }>(UPLOAD_API_FILES_URL, {
    headers: uploadApiHeaders(),
    signal,
    params: { folder: UPLOAD_API_FOLDER, sort: 'created', order: 'desc' }
  }))?.data;

  return response?.files.filter(f => !f.isDir) || [];
}

async function getUniqueUploadApiFileName(originalName: string, signal?: AbortSignal): Promise<string> {
  const existing = (await getUploadApiFiles(signal))?.map(f => f.name);
  const ext = extname(originalName).toLowerCase();
  let name: string;

  do {
    name = randomBytes(12).toString('hex').toUpperCase() + ext;
  } while (existing.includes(name));

  return name;
}

export async function getUploadApiUploadLink(req: express.Request, file: MFile, signal?: AbortSignal,
                                             expiry = UPLOAD_API_DEFAULT_EXPIRY): Promise<string> {
  if (!process.env.UPLOAD_API_KEY)
    throw new Error('Upload API: no API key configured');

  let link: string;
  let error: string;

  try {
    const form = new FormData();
    const fileName = await getUniqueUploadApiFileName(file.originalname, signal);

    form.append('file', await openAsBlob(file.path, { type: file.mimetype }), fileName);
    form.append('expiry', expiry.toString());
    form.append('folder', UPLOAD_API_FOLDER);

    const response = await getUploadApi().post(UPLOAD_API_UPLOAD_URL, form, {
      headers: uploadApiHeaders(),
      signal,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      onUploadProgress: evt => {
        if (evt.total)
          reportUploadProgress(req, evt.loaded * 100 / evt.total);
      }
    });

    link = response.data?.url;

    if (!link)
      error = 'No link returned';
  }
  catch (e) {
    const data = (e as any).response?.data;

    error = data?.message || data?.error || (e as any).message || e.toString();
  }

  reportUploadProgress(req, 0);
  doApiUploaderFileMaintenance().catch();

  if (link)
    return link;

  throw new Error('Upload API: ' + (error || 'failed to upload file'));
}

async function deleteUploadApiFile(file: ApiFile): Promise<void> {
  const url = UPLOAD_API_DELETE_URL.replace('<ID>', file.fileId);
  await getUploadApi().delete(url, { headers: uploadApiHeaders() });
}

let doingMaintenance = false;

async function doApiUploaderFileMaintenance(): Promise<void> {
  if (doingMaintenance)
    return;

  doingMaintenance = true;

  const files = await getUploadApiFiles();

  while (files.length > UPLOAD_API_MAX_FILES)
    await deleteUploadApiFile(files.pop());

  let totalSize = files.reduce((acc, file) => acc + file.size, 0);

  while (totalSize > UPLOAD_API_MAX_TOTAL_SIZE) {
    const lastFile = files.pop();
    totalSize -= lastFile.size;
    await deleteUploadApiFile(lastFile);
  }

  doingMaintenance = false;
}
