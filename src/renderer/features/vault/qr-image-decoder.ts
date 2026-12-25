import jsQR from 'jsqr';
import { parseOtpAuthUri, type NormalizedVaultTotpConfig } from '../../../shared/vault-totp';

const MAX_QR_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_DECODE_DIMENSION = 1400;

export type DecodeQrImageResult =
  | {
      readonly ok: true;
      readonly rawText: string;
      readonly config: NormalizedVaultTotpConfig;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

interface NativeBarcodeDetectorLike {
  detect: (source: ImageBitmap | HTMLImageElement | HTMLCanvasElement) => Promise<
    Array<{ readonly rawValue?: string }>
  >;
}

/**
 * Pure RGBA pixel decoder backed by offline `jsqr` (handles both dark-on-light
 * and inverted light-on-dark QR screenshots). Exported for deterministic unit tests.
 */
export function decodeQrFromImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): string | null {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) {
    return null;
  }
  const decoded = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });
  const text = decoded?.data.trim() ?? '';
  return text.length > 0 ? text : null;
}

/**
 * Strictly parses a decoded QR string into a validated TOTP config (`otpauth://totp/...`
 * or raw Base32 secret). Fails closed on non-TOTP QR codes (URLs, Wi-Fi, etc.).
 */
export function parseTotpQrPayload(rawText: string): DecodeQrImageResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: '图片中的二维码内容为空' };
  }
  const parsed = parseOtpAuthUri(trimmed);
  if (!parsed.ok) {
    return {
      ok: false,
      message: `已识别二维码，但不是有效的 2FA 动态码：${parsed.message}`,
    };
  }
  return {
    ok: true,
    rawText: trimmed,
    config: parsed.config,
  };
}

async function tryNativeBarcodeDetector(
  source: HTMLCanvasElement,
): Promise<string | null> {
  const globalDetector = (
    globalThis as unknown as {
      BarcodeDetector?: new (opts?: { formats?: string[] }) => NativeBarcodeDetectorLike;
    }
  ).BarcodeDetector;
  if (typeof globalDetector !== 'function') {
    return null;
  }
  try {
    const detector = new globalDetector({ formats: ['qr_code'] });
    const hits = await detector.detect(source);
    for (const hit of hits) {
      const value = hit.rawValue?.trim() ?? '';
      if (value.length > 0) {
        return value;
      }
    }
  } catch {
    // Fall through cleanly when Chromium BarcodeDetector is unsupported
  }
  return null;
}

function loadImageElement(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('无法读取该图片文件，请确认为有效 PNG / JPG / WebP 截图'));
    };
    img.src = url;
  });
}

function drawScaledToCanvas(
  img: HTMLImageElement,
  maxDimension: number,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; width: number; height: number } {
  const naturalW = img.naturalWidth || img.width;
  const naturalH = img.naturalHeight || img.height;
  if (naturalW <= 0 || naturalH <= 0) {
    throw new Error('图片尺寸无效');
  }
  const scale =
    Math.max(naturalW, naturalH) > maxDimension
      ? maxDimension / Math.max(naturalW, naturalH)
      : 1;
  const width = Math.max(1, Math.round(naturalW * scale));
  const height = Math.max(1, Math.round(naturalH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('当前环境无法创建 Canvas 解码上下文');
  }
  // Fill opaque white backdrop so transparent PNG QR codes decode cleanly.
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  return { canvas, ctx, width, height };
}

/**
 * Decodes an `otpauth://totp/...` (or raw Base32) QR code from a pasted,
 * dragged, or uploaded image `Blob` completely offline in the renderer.
 */
export async function decodeTotpFromImageBlob(blob: Blob): Promise<DecodeQrImageResult> {
  if (blob.size <= 0) {
    return { ok: false, message: '图片内容为空，请重新截图或选择文件' };
  }
  if (blob.size > MAX_QR_IMAGE_BYTES) {
    return { ok: false, message: '图片体积超过 12 MB 上限，请裁剪二维码区域后重试' };
  }
  if (blob.type && !blob.type.toLowerCase().startsWith('image/')) {
    return { ok: false, message: '仅支持 PNG / JPG / WebP 等常见图片格式' };
  }

  let img: HTMLImageElement;
  try {
    img = await loadImageElement(blob);
  } catch (err: unknown) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '图片解码失败',
    };
  }

  try {
    const { canvas, ctx, width, height } = drawScaledToCanvas(img, MAX_DECODE_DIMENSION);
    const imageData = ctx.getImageData(0, 0, width, height);
    let rawText = decodeQrFromImageData(imageData.data, width, height);

    // Retry at a lower resolution for noisy high-DPI full-screen screenshots
    if (!rawText && Math.max(width, height) > 800) {
      const smaller = drawScaledToCanvas(img, 760);
      const smallerData = smaller.ctx.getImageData(0, 0, smaller.width, smaller.height);
      rawText = decodeQrFromImageData(smallerData.data, smaller.width, smaller.height);
    }

    if (!rawText) {
      rawText = await tryNativeBarcodeDetector(canvas);
    }

    if (!rawText) {
      return {
        ok: false,
        message: '未在图片中识别到清晰的二维码，请尽量只截取二维码区域后重试',
      };
    }

    return parseTotpQrPayload(rawText);
  } catch (err: unknown) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '二维码识别失败',
    };
  }
}
