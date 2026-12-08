import { z } from 'zod';
import {
  SlackFileAttachmentSchema,
  type SlackFileAttachment,
} from '../../shared/types';

export const MAX_EXTRACTED_FILES_PER_MESSAGE = 20;

const EXTRACT_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
]);

export const STRICT_PREVIEW_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export const StoredSlackFileAttachmentSchema = SlackFileAttachmentSchema.extend({
  urlPrivate: z.string().nullable().optional(),
  thumbUrl: z.string().nullable().optional(),
});
export type StoredSlackFileAttachment = z.infer<typeof StoredSlackFileAttachmentSchema>;

export interface ClassifiedSlackFileUrl {
  readonly url: string;
  readonly hostKind: 'slack' | 'slack_edge';
  readonly sendAuth: boolean;
}

/**
 * Classifies and validates a Slack file/thumbnail URL against the strict HTTPS allowlist:
 * - `files.slack.com` / `*.slack.com`: authenticated Slack file hosts (`sendAuth: true`)
 * - `*.slack-edge.com`: public/signed CDN hosts (`sendAuth: false` — Authorization MUST be stripped)
 * Rejects non-HTTPS, embedded credentials, non-standard ports, and any other host fail-closed.
 */
export function classifyAllowedSlackFileUrl(rawUrl: string): ClassifiedSlackFileUrl | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '443') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'files.slack.com' ||
      (host.endsWith('.slack.com') && host.length > '.slack.com'.length)
    ) {
      return { url: parsed.toString(), hostKind: 'slack', sendAuth: true };
    }
    if (host.endsWith('.slack-edge.com') && host.length > '.slack-edge.com'.length) {
      return { url: parsed.toString(), hostKind: 'slack_edge', sendAuth: false };
    }
    return null;
  } catch {
    return null;
  }
}

export function isSafeSlackFileUrl(rawUrl: string): boolean {
  return classifyAllowedSlackFileUrl(rawUrl) !== null;
}

function pickSafeUrl(candidates: readonly unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const classified = classifyAllowedSlackFileUrl(candidate);
    if (classified) {
      return classified.url;
    }
  }
  return null;
}

/**
 * Strips server-only private/thumbnail URLs before exposing file metadata to Renderer or Mobile clients.
 */
export function toPublicSlackFileAttachment(file: StoredSlackFileAttachment): SlackFileAttachment {
  return {
    id: file.id,
    name: file.name,
    mimetype: file.mimetype,
    size: file.size,
    isImage: file.isImage,
  };
}

const RawSlackFileEntrySchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  title: z.string().optional(),
  mimetype: z.string().optional(),
  size: z.number().optional(),
  thumb_720: z.string().optional(),
  thumb_480: z.string().optional(),
  thumb_360: z.string().optional(),
  url_private: z.string().optional(),
  url_private_download: z.string().optional(),
});

/**
 * Extracts bounded file attachment metadata (including server-only `thumbUrl` & `urlPrivate`)
 * from raw Slack `files[]` arrays on Socket Mode events, history, and search matches.
 */
export function extractSlackFilesFromRaw(rawFiles: unknown): StoredSlackFileAttachment[] {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return [];
  }

  const out: StoredSlackFileAttachment[] = [];
  const seenIds = new Set<string>();

  for (const raw of rawFiles) {
    if (out.length >= MAX_EXTRACTED_FILES_PER_MESSAGE) {
      break;
    }
    const parsed = RawSlackFileEntrySchema.safeParse(raw);
    if (!parsed.success) {
      continue;
    }
    const rec = parsed.data;
    const id = rec.id?.trim() ?? '';
    if (id.length === 0 || id.length > 128 || seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);

    const rawName =
      rec.name && rec.name.trim().length > 0
        ? rec.name.trim()
        : rec.title && rec.title.trim().length > 0
          ? rec.title.trim()
          : 'attachment';
    const name = rawName.slice(0, 256);

    const rawMime =
      rec.mimetype && rec.mimetype.trim().length > 0
        ? rec.mimetype.trim().toLowerCase()
        : 'application/octet-stream';
    const mimetype = rawMime.slice(0, 128);

    const size =
      typeof rec.size === 'number' && Number.isFinite(rec.size) && rec.size >= 0
        ? Math.floor(rec.size)
        : 0;

    const isImage = mimetype.startsWith('image/') && EXTRACT_IMAGE_MIMES.has(mimetype);
    const thumbUrl = pickSafeUrl([rec.thumb_720, rec.thumb_480, rec.thumb_360]);
    const urlPrivate = pickSafeUrl([rec.url_private, rec.url_private_download]);

    out.push({
      id,
      name,
      mimetype,
      size,
      isImage,
      urlPrivate,
      thumbUrl,
    });
  }

  return out;
}
