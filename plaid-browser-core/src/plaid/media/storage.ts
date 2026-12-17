/**
 * plaid.media.storage: a document's recording, stored as media/<document id>.<extension>.
 *
 * Counterpart: plaid-core/src/main/plaid/media/storage.clj, which names the type by sniffing the bytes (Apache
 * Tika). ILLUSION: here the type comes from the upload's Content-Type, then the file name's extension.
 */
import type { Files } from '../../adapters/files.ts';
import { HttpError } from '../util/http.ts';

const BY_TYPE: Record<string, string> = {
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav', 'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/flac': 'flac', 'audio/ogg': 'ogg', 'audio/webm': 'webm',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/ogg': 'ogv',
};
const TYPE_OF: Record<string, string> = {
  wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', flac: 'audio/flac', ogg: 'audio/ogg', webm: 'video/webm',
  mp4: 'video/mp4', mov: 'video/quicktime', ogv: 'video/ogg',
};

export function nameType(file: File): { extension: string; 'content-type': string } {
  const fromType = BY_TYPE[file.type.split(';')[0].trim().toLowerCase()];
  const fromName = /\.([A-Za-z0-9]+)$/.exec(file.name)?.[1].toLowerCase();
  const extension = fromType ?? (fromName && TYPE_OF[fromName] ? fromName : undefined);
  if (!extension) throw new HttpError(415, 'not a media file we can store, or an extension we cannot name');
  return { extension, 'content-type': TYPE_OF[extension] };
}

/** The stored recording of a document: its path and extension, or null. */
export async function find(files: Files, documentId: string): Promise<{ path: string; extension: string } | null> {
  const name = (await files.list('media')).find((n) => n.startsWith(`${documentId}.`));
  return name ? { path: `media/${name}`, extension: name.slice(documentId.length + 1) } : null;
}

/** The media URL's `?v=`: the stored file's last-modified time and size, as storage.clj media-version. */
export async function version(files: Files, documentId: string): Promise<{ path: string; version: string; file: File } | null> {
  const found = await find(files, documentId);
  const file = found && (await files.get(found.path));
  return file && found ? { path: found.path, version: `${file.lastModified}-${file.size}`, file } : null;
}
